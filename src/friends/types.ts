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
