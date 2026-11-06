// Relay-side (SharedJSContext) reader of the Steam client's FriendStore.
// Internal: deliberately not exposed on the public SteamApi.
import { isCmConnected } from '../steam-internals/cm-transport';
import type { FriendStatus, FriendSummary, FriendsListResult } from './types';

export const STEAM_AVATAR_CDN = 'https://avatars.fastly.steamstatic.com/';
const DEFAULT_AVATAR_HASH = 'fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb';

function friendStore(): any | undefined {
  if (typeof window === 'undefined') return undefined;
  try { return (window as any).g_FriendsUIApp?.FriendStore; } catch { return undefined; }
}

export function avatarUrlFromHash(hash?: string): string | undefined {
  if (!hash) return undefined;
  const h = /^0+$/.test(hash) ? DEFAULT_AVATAR_HASH : hash;
  return STEAM_AVATAR_CDN + h + '_full.jpg';
}

/** EPersonaState: 0 offline, 1 online, 2 busy, 3 away, 4 snooze, 5 looking to trade, 6 looking to play, 7 invisible. */
export function statusFromPersona(state: number, appId: number): FriendStatus {
  if (state === 0 || state === 7) return 'offline';
  if (appId !== 0) return 'in_game';
  return state === 3 || state === 4 ? 'away' : 'online';
}

/** undefined for a player without a usable id: it would reach the wire as
 *  steam_id "undefined" / account_id null and could never be looked up. */
function mapPlayer(p: any): FriendSummary | undefined {
  const steamId = p.steamid64 === undefined || p.steamid64 === null ? '' : String(p.steamid64);
  const accountId = Number(p.accountid);
  if (!/^\d+$/.test(steamId) || !Number.isInteger(accountId) || accountId <= 0) return undefined;
  const persona = p.persona ?? {};
  const appId = Number(persona.m_unGamePlayedAppID) || 0;
  const lastSeen = Number(persona.m_rtLastSeenOnline) || 0;
  return {
    steamId,
    accountId,
    personaName: persona.m_strPlayerName || undefined,
    nickname: p.has_nickname && p.nickname ? String(p.nickname) : undefined,
    avatarUrl: avatarUrlFromHash(persona.m_strAvatarHash),
    status: statusFromPersona(Number(persona.m_ePersonaState) || 0, appId),
    inGameAppId: appId || undefined,
    lastSeenOnline: lastSeen || undefined,
  };
}

export function isFriendsListReady(): boolean {
  return friendStore()?.friends_list_ready === true;
}

export function readFriendsList(): FriendsListResult {
  const store = friendStore();
  const connected = isCmConnected();
  if (store?.friends_list_ready !== true) return { ready: false, connected, friends: [] };
  const all: any[] = Array.isArray(store.all_friends) ? store.all_friends : [];
  const friends: FriendSummary[] = [];
  for (const p of all) {
    if (p?.is_friend !== true) continue;
    const f = mapPlayer(p);
    if (f) friends.push(f);
  }
  return { ready: true, connected, friends };
}

export function findFriend(steamId: string): FriendSummary | undefined {
  return readFriendsList().friends.find((f) => f.steamId === steamId);
}
