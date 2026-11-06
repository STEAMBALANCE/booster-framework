import type { GamePrice } from '../api/api-types';

export type FriendStatus = 'online' | 'in_game' | 'away' | 'offline';

export interface FriendSummary {
  steamId: string;
  accountId: number;
  personaName?: string;
  nickname?: string;
  avatarUrl?: string;
  status: FriendStatus;
  inGameAppId?: number;
  /** Unix seconds. */
  lastSeenOnline?: number;
}

export interface FriendsListResult {
  ready: boolean;
  connected?: boolean;
  friends: FriendSummary[];
}

export interface FriendGame {
  appid: number;
  name: string;
  playtimeForeverMinutes: number;
  playtimeTwoWeeksMinutes?: number;
  /** Up to 20 store tag ids by weight; [] = no tags or delisted; absent = not loaded. */
  tags?: number[];
  /** Current user's store price (his wallet currency); absent = not loaded. */
  price?: GamePrice;
}

export interface FriendLibrary {
  /** false = the friend hid "Game details"; games is then empty. */
  visible: boolean;
  /** ISO 4217 of the current user's store prices; undefined when no price was formatted. */
  currency?: string;
  /** Tag id (as string) -> name, only for tags present in games. */
  tagNames: Record<string, string>;
  games: FriendGame[];
}

export interface FriendData {
  steamId: string;
  accountId: number;
  personaName?: string;
  avatarUrl?: string;
  level?: number;
  /** Unix seconds; undefined = private profile or a Steam failure. */
  createdAt?: number;
  library: FriendLibrary;
}

export type FriendDataErrorCode =
  | 'sb_invalid_steam_id'
  | 'sb_steam_offline'
  | 'sb_not_a_friend'
  | 'sb_steam_error'
  | 'sb_collection_timeout';

/** capturedAt: unix milliseconds of the collection (kept on cache hits). */
export type FriendDataOutcome =
  | { ok: true; capturedAt: number; data: FriendData }
  | { ok: false; code: FriendDataErrorCode; message?: string };
