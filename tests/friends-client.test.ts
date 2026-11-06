import { test, expect } from 'bun:test';
import { RELAY_CHANNEL } from '../src/relay/protocol';
import { makeFriendsClient } from '../src/friends/client';

test('getFriends round-trips via the relay', async () => {
  const fake = new BroadcastChannel(RELAY_CHANNEL);
  fake.addEventListener('message', (ev: MessageEvent) => {
    const m = ev.data as { kind?: string; requestId?: number } | undefined;
    if (m?.kind !== 'get-friends') return;
    fake.postMessage({ kind: 'friends-ok', requestId: m.requestId, result: { ready: true, friends: [{ steamId: '1', accountId: 1, status: 'online' }] } });
  });
  try {
    const r = await makeFriendsClient().getFriends();
    expect(r.ready).toBe(true);
    expect(r.friends[0].status).toBe('online');
  } finally { fake.close(); }
});

test('getFriends resolves the fallback on timeout', async () => {
  process.env['SB_FRIENDS_RELAY_TIMEOUT_MS'] = '30';
  try {
    expect(await makeFriendsClient().getFriends()).toEqual({ ready: false, friends: [] });
  } finally { delete process.env['SB_FRIENDS_RELAY_TIMEOUT_MS']; }
});
