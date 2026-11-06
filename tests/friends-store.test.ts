import { test, expect, afterEach } from 'bun:test';
import { readFriendsList, findFriend, isFriendsListReady, avatarUrlFromHash, statusFromPersona, STEAM_AVATAR_CDN } from '../src/friends/store';

const HASH = 'ab'.repeat(20);

function player(over: Record<string, unknown> = {}, persona: Record<string, unknown> = {}) {
  return {
    steamid64: '76561198000000001', accountid: 39734273, is_friend: true, has_nickname: false, nickname: '',
    persona: { m_strPlayerName: 'Alex', m_strAvatarHash: HASH, m_ePersonaState: 1, m_unGamePlayedAppID: 730, m_rtLastSeenOnline: 1793900000, ...persona },
    ...over,
  };
}

function setStore(store: unknown, cm?: unknown) {
  (globalThis as any).window = { g_FriendsUIApp: { FriendStore: store, CMInterface: cm } };
}

afterEach(() => { delete (globalThis as any).window; });

test('maps a friend', () => {
  setStore({ friends_list_ready: true, all_friends: [player()] });
  const r = readFriendsList();
  expect(r.ready).toBe(true);
  expect(r.friends).toEqual([{
    steamId: '76561198000000001', accountId: 39734273, personaName: 'Alex', nickname: undefined,
    avatarUrl: STEAM_AVATAR_CDN + HASH + '_full.jpg', status: 'in_game', inGameAppId: 730, lastSeenOnline: 1793900000,
  }]);
  expect(r.friends[0].nickname).toBeUndefined();
});

test('keeps nickname when has_nickname', () => {
  setStore({ friends_list_ready: true, all_friends: [player({ has_nickname: true, nickname: 'Bud' })] });
  expect(readFriendsList().friends[0].nickname).toBe('Bud');
});

test('statusFromPersona table', () => {
  for (const [s, a, want] of [
    [0, 0, 'offline'], [7, 0, 'offline'], [0, 730, 'offline'], [7, 730, 'offline'],
    [1, 0, 'online'], [2, 0, 'online'], [5, 0, 'online'], [6, 0, 'online'],
    [3, 0, 'away'], [4, 0, 'away'],
    [1, 730, 'in_game'], [3, 730, 'in_game'], [4, 730, 'in_game'], [2, 730, 'in_game'],
  ] as const) expect(statusFromPersona(s, a)).toBe(want);
});

test('avatarUrlFromHash: all-zero hash maps to the default avatar, empty to undefined', () => {
  expect(avatarUrlFromHash('0'.repeat(40))).toBe(STEAM_AVATAR_CDN + 'fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb_full.jpg');
  expect(avatarUrlFromHash('')).toBeUndefined();
  expect(avatarUrlFromHash(undefined)).toBeUndefined();
});

test('skips non-friends', () => {
  setStore({ friends_list_ready: true, all_friends: [player(), player({ steamid64: '76561198000000002', is_friend: false })] });
  expect(readFriendsList().friends.length).toBe(1);
});

test('not ready gives an empty list', () => {
  setStore({ friends_list_ready: false, all_friends: [player()] });
  expect(readFriendsList()).toEqual({ ready: false, connected: undefined, friends: [] });
  expect(isFriendsListReady()).toBe(false);
});

test('no FriendStore gives ready false', () => {
  (globalThis as any).window = {};
  expect(readFriendsList().ready).toBe(false);
  expect(readFriendsList().friends).toEqual([]);
  expect(isFriendsListReady()).toBe(false);
});

test('connected mirrors isCmConnected', () => {
  setStore({ friends_list_ready: true, all_friends: [] }, { BConnectedToServer: () => true });
  expect(readFriendsList().connected).toBe(true);
  expect(isFriendsListReady()).toBe(true);
});

test('findFriend hit and miss', () => {
  setStore({ friends_list_ready: true, all_friends: [player()] });
  expect(findFriend('76561198000000001')?.accountId).toBe(39734273);
  expect(findFriend('76561198000000009')).toBeUndefined();
});

test('skips players without a usable steamid64 or account id', () => {
  setStore({ friends_list_ready: true, all_friends: [
    player({ steamid64: undefined }),
    player({ steamid64: '' }),
    player({ steamid64: null }),
    player({ steamid64: '76561198000000003', accountid: undefined }),
    player({ steamid64: '76561198000000004', accountid: 'x' }),
    player({ steamid64: '76561198000000005', accountid: 0 }),
    player(),
  ] });
  expect(readFriendsList().friends.map((f) => f.steamId)).toEqual(['76561198000000001']);
  expect(findFriend('undefined')).toBeUndefined();
  expect(findFriend('76561198000000003')).toBeUndefined();
});
