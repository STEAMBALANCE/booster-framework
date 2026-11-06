import { test, expect, afterEach } from 'bun:test';
import { handleGetFriends, handleGetFriendData } from '../src/friends/relay';

afterEach(() => { delete (globalThis as any).window; });

test('handleGetFriends posts friends-ok with the list', () => {
  (globalThis as any).window = { g_FriendsUIApp: { FriendStore: { friends_list_ready: true, all_friends: [] } } };
  const posted: any[] = [];
  handleGetFriends({ kind: 'get-friends', requestId: 3 }, { postMessage: (m: any) => posted.push(m) });
  expect(posted).toEqual([{ kind: 'friends-ok', requestId: 3, result: { ready: true, connected: undefined, friends: [] } }]);
});

test('handleGetFriendData posts friend-data-ok with the outcome', async () => {
  (globalThis as any).window = { g_FriendsUIApp: { FriendStore: { friends_list_ready: true, all_friends: [] } } };
  const posted: any[] = [];
  const bc = { postMessage: (m: any) => posted.push(m) };
  await handleGetFriendData({ kind: 'get-friend-data', requestId: 4, steamId: 'x', deadlineAt: Date.now() + 1000 }, bc);
  await handleGetFriendData({ kind: 'get-friend-data', requestId: 5, steamId: '76561198000000001', deadlineAt: Date.now() + 1000 }, bc);
  expect(posted).toEqual([
    { kind: 'friend-data-ok', requestId: 4, outcome: { ok: false, code: 'sb_invalid_steam_id' } },
    { kind: 'friend-data-ok', requestId: 5, outcome: { ok: false, code: 'sb_not_a_friend' } },
  ]);
});
