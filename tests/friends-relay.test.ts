import { test, expect, afterEach } from 'bun:test';
import { handleGetFriends } from '../src/friends/relay';

afterEach(() => { delete (globalThis as any).window; });

test('handleGetFriends posts friends-ok with the list', () => {
  (globalThis as any).window = { g_FriendsUIApp: { FriendStore: { friends_list_ready: true, all_friends: [] } } };
  const posted: any[] = [];
  handleGetFriends({ kind: 'get-friends', requestId: 3 }, { postMessage: (m: any) => posted.push(m) });
  expect(posted).toEqual([{ kind: 'friends-ok', requestId: 3, result: { ready: true, connected: undefined, friends: [] } }]);
});
