// Main-side collectors for the friends feature: turn the internal FriendsClient
// results into the snake_case wire payloads the front end sees. Mirrors the user /
// Family View gates of collectRatePayload. NOT part of the public SteamApi.
import type { SteamApi } from '../api/api-types';
import {
  RATE_ERR_USER_UNAVAILABLE, RATE_ERR_FAMILY_VIEW_LOCKED, RATE_ERR_COLLECTION_TIMEOUT,
  getCollectionBudgetMs, withinBudget,
} from '../rate-account';
import type { FriendsClient } from './client';
import type { FriendGame, FriendStatus } from './types';

export const FRIENDS_ERR_STEAM_OFFLINE = 'sb_steam_offline';
export const FRIENDS_ERR_INVALID_REQUEST = 'sb_invalid_request';

export interface FriendSummaryWire {
  steam_id: string;
  account_id: number;
  persona_name: string | null;
  nickname: string | null;
  avatar_url: string | null;
  status: FriendStatus;
  in_game_appid: number | null;
  last_seen_online: number | null;
}
export interface FriendsPayload {
  captured_at: number;
  ready: boolean;
  friends: FriendSummaryWire[];
}
export interface FriendGameWire {
  appid: number;
  name: string;
  playtime_forever_minutes: number;
  playtime_two_weeks_minutes?: number;
  tags?: number[];
  price: number | null;
  original_price: number | null;
}
export interface FriendLibraryWire {
  visible: boolean;
  currency: string | null;
  tag_names: Record<string, string>;
  games: FriendGameWire[];
}
export interface FriendPayload {
  captured_at: number;
  steam_id: string;
  account_id: number;
  persona_name: string | null;
  avatar_url: string | null;
  level: number | null;
  created_at: number | null;
  library: FriendLibraryWire;
}

export interface FriendsHostDeps {
  steam: SteamApi;
  friends: FriendsClient;
}

const n = <T>(v: T | undefined | null): T | null => (v === undefined || v === null ? null : v);

const USER_MSG = 'no Steam user snapshot (signed out, or Family View lock)';

/** User + Family View gates; returns the shared deadline. */
async function gate(steam: SteamApi): Promise<number> {
  const deadline = Date.now() + getCollectionBudgetMs();
  try {
    await withinBudget(
      steam.getCurrentUserAsync(Math.max(1, deadline - Date.now())),
      deadline, RATE_ERR_USER_UNAVAILABLE, USER_MSG);
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (!msg.includes('user-wait-timeout')) throw e;
    throw new Error(`${RATE_ERR_USER_UNAVAILABLE}: ${USER_MSG}`);
  }
  // `undefined` = unknown (older client): proceed, like collectRatePayload.
  const parental = await withinBudget(
    typeof steam.getParentalState === 'function' ? steam.getParentalState() : Promise.resolve(undefined),
    deadline, RATE_ERR_COLLECTION_TIMEOUT, 'collection did not finish');
  if (parental?.locked) {
    throw new Error(`${RATE_ERR_FAMILY_VIEW_LOCKED}: Steam Family View is active - unlock it with the PIN and retry`);
  }
  return deadline;
}

export async function collectFriendsPayload(d: FriendsHostDeps, now: number): Promise<FriendsPayload> {
  const deadline = await gate(d.steam);
  const res = await withinBudget(d.friends.getFriends(), deadline, RATE_ERR_COLLECTION_TIMEOUT, 'collection did not finish');
  if (!res.ready && res.connected === false) {
    throw new Error(`${FRIENDS_ERR_STEAM_OFFLINE}: Steam is offline or has no connection to its servers`);
  }
  return {
    captured_at: now,
    ready: res.ready,
    friends: res.friends.map((f) => ({
      steam_id: f.steamId,
      account_id: f.accountId,
      persona_name: n(f.personaName),
      nickname: n(f.nickname),
      avatar_url: n(f.avatarUrl),
      status: f.status,
      in_game_appid: n(f.inGameAppId),
      last_seen_online: n(f.lastSeenOnline),
    })),
  };
}

function mapGame(g: FriendGame): FriendGameWire {
  return {
    appid: g.appid,
    name: g.name,
    playtime_forever_minutes: g.playtimeForeverMinutes,
    playtime_two_weeks_minutes: g.playtimeTwoWeeksMinutes,
    tags: g.tags,
    price: g.price?.finalMinor ?? null,
    original_price: g.price?.originalMinor ?? null,
  };
}

export async function collectFriendPayload(d: FriendsHostDeps, steamId: string): Promise<FriendPayload> {
  const deadline = await gate(d.steam);
  // The relay job is told when this budget ends so it never runs past it.
  const out = await withinBudget(d.friends.getFriendData(steamId, deadline), deadline, RATE_ERR_COLLECTION_TIMEOUT, 'collection did not finish');
  if (!out.ok) throw new Error(`${out.code}: ${out.message ?? 'friend data unavailable'}`);
  const { data } = out;
  const currency = data.library.currency
    ?? await withinBudget(d.steam.getStoreCurrency(), deadline, RATE_ERR_COLLECTION_TIMEOUT, 'collection did not finish');
  return {
    captured_at: out.capturedAt,
    steam_id: data.steamId,
    account_id: data.accountId,
    persona_name: n(data.personaName),
    avatar_url: n(data.avatarUrl),
    level: n(data.level),
    created_at: n(data.createdAt),
    library: {
      visible: data.library.visible,
      currency: n(currency),
      tag_names: data.library.tagNames,
      games: data.library.games.map(mapGame),
    },
  };
}

/** Entry point behind the per-launch secret global. */
export function dispatchFriendsCall(d: FriendsHostDeps, req: unknown): Promise<FriendsPayload | FriendPayload> {
  const r = (req && typeof req === 'object' ? req : {}) as { op?: unknown; steamId?: unknown };
  if (r.op === 'list') return collectFriendsPayload(d, Date.now());
  if (r.op === 'friend' && typeof r.steamId === 'string') return collectFriendPayload(d, r.steamId);
  return Promise.reject(new Error(`${FRIENDS_ERR_INVALID_REQUEST}: unknown friends request`));
}
