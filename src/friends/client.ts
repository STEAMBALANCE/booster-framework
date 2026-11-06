// Internal Main-side client for the friends relay. NOT part of the public SteamApi:
// friends are other people's personal data and third-party plugins may hold Capability.Steam.
import { createRelayChannel } from '../relay/channel';
import { makeRelayCall } from '../relay/call';
import type { FriendsListResult } from './types';

const FRIENDS_REQUEST_ID_BASE = 300_000;
const GET_FRIENDS_TIMEOUT_MS = 5000;

function getFriendsTimeoutMs(): number {
  const raw = typeof process !== 'undefined' ? process.env?.['SB_FRIENDS_RELAY_TIMEOUT_MS'] : undefined;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : GET_FRIENDS_TIMEOUT_MS;
}

export interface FriendsClient {
  getFriends(): Promise<FriendsListResult>;
}

export function makeFriendsClient(relaySecret?: string): FriendsClient {
  const call = makeRelayCall(createRelayChannel(relaySecret), FRIENDS_REQUEST_ID_BASE);
  return {
    getFriends: () => call<FriendsListResult>('get-friends', {}, 'friends-ok',
      (m) => m.result as FriendsListResult, { ready: false, friends: [] }, getFriendsTimeoutMs()),
  };
}
