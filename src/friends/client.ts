// Internal Main-side client for the friends relay. NOT part of the public SteamApi:
// friends are other people's personal data and third-party plugins may hold Capability.Steam.
import { createRelayChannel } from '../relay/channel';
import { makeRelayCall } from '../relay/call';
import type { Registry } from '../registry';
import type { FriendDataOutcome, FriendsListResult } from './types';

// 300_000 is taken by api/keys.ts on the same relay channel.
const FRIENDS_REQUEST_ID_BASE = 400_000;
const GET_FRIENDS_TIMEOUT_MS = 5000;
/** Main-side wait for one friend's data; the relay caps the job itself at 25 s. */
const GET_FRIEND_DATA_TIMEOUT_MS = 30000;

function envTimeoutMs(name: string, fallback: number): number {
  const raw = typeof process !== 'undefined' ? process.env?.[name] : undefined;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function getFriendsTimeoutMs(): number {
  return envTimeoutMs('SB_FRIENDS_RELAY_TIMEOUT_MS', GET_FRIENDS_TIMEOUT_MS);
}

export function getFriendDataTimeoutMs(): number {
  return envTimeoutMs('SB_FRIEND_DATA_RELAY_TIMEOUT_MS', GET_FRIEND_DATA_TIMEOUT_MS);
}

export interface FriendsClient {
  getFriends(): Promise<FriendsListResult>;
  /** deadlineAt: unix ms when the caller stops waiting (e.g. the host's collection
   *  budget); the relay job gets the earlier of it and now + the relay wait. */
  getFriendData(steamId: string, deadlineAt?: number): Promise<FriendDataOutcome>;
}

export function makeFriendsClient(
  relaySecret?: string,
  // The channel is released on framework re-injection (rollbackAll), like the
  // steam / keys / ui channels; calls still pending then resolve their fallbacks.
  registry?: Registry,
  // Test-only seam: inject a fake BroadcastChannel constructor.
  _bcCtor?: new (channel: string) => BroadcastChannel,
): FriendsClient {
  const ch = createRelayChannel(relaySecret, _bcCtor);
  registry?.push({
    description: 'friends-bc',
    undo: () => { try { ch.close(); } catch { /* */ } },
  });
  const call = makeRelayCall(ch, FRIENDS_REQUEST_ID_BASE);
  return {
    getFriends: () => call<FriendsListResult>('get-friends', {}, 'friends-ok',
      (m) => m.result as FriendsListResult, { ready: false, friends: [] }, getFriendsTimeoutMs()),
    getFriendData: (steamId, deadlineAt) => {
      const timeoutMs = getFriendDataTimeoutMs();
      const waitEnd = Date.now() + timeoutMs;
      const jobDeadline = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? Math.min(waitEnd, deadlineAt) : waitEnd;
      return call<FriendDataOutcome>('get-friend-data', { steamId, deadlineAt: jobDeadline }, 'friend-data-ok',
        (m) => m.outcome as FriendDataOutcome, { ok: false, code: 'sb_collection_timeout' }, timeoutMs);
    },
  };
}
