import { test, expect } from 'bun:test';
import { RELAY_CHANNEL } from '../src/relay/protocol';
import { makeFriendsClient, getFriendDataTimeoutMs } from '../src/friends/client';
import { createRegistry } from '../src/registry';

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

const FRIEND_ID = '76561198000000001';

test('getFriendData posts steamId and deadlineAt and resolves the outcome', async () => {
  const fake = new BroadcastChannel(RELAY_CHANNEL);
  let got: { requestId?: number; steamId?: string; deadlineAt?: number } | undefined;
  fake.addEventListener('message', (ev: MessageEvent) => {
    const m = ev.data as { kind?: string; requestId?: number; steamId?: string; deadlineAt?: number } | undefined;
    if (m?.kind !== 'get-friend-data') return;
    got = m;
    fake.postMessage({ kind: 'friend-data-ok', requestId: m.requestId, outcome: { ok: false, code: 'sb_not_a_friend' } });
  });
  const before = Date.now();
  try {
    const r = await makeFriendsClient().getFriendData(FRIEND_ID);
    expect(r).toEqual({ ok: false, code: 'sb_not_a_friend' });
    expect(got?.steamId).toBe(FRIEND_ID);
    expect(got?.requestId).toBe(400_000);
    expect(got!.deadlineAt!).toBeGreaterThanOrEqual(before + 30000);
    expect(got!.deadlineAt!).toBeLessThanOrEqual(Date.now() + 30000);
  } finally { fake.close(); }
});

test('getFriendData resolves sb_collection_timeout when the relay is silent', async () => {
  process.env['SB_FRIEND_DATA_RELAY_TIMEOUT_MS'] = '30';
  try {
    expect(await makeFriendsClient().getFriendData(FRIEND_ID)).toEqual({ ok: false, code: 'sb_collection_timeout' });
  } finally { delete process.env['SB_FRIEND_DATA_RELAY_TIMEOUT_MS']; }
});

test('getFriendDataTimeoutMs defaults to 30 s and honours a valid override', () => {
  try {
    expect(getFriendDataTimeoutMs()).toBe(30000);
    process.env['SB_FRIEND_DATA_RELAY_TIMEOUT_MS'] = 'nope';
    expect(getFriendDataTimeoutMs()).toBe(30000);
    process.env['SB_FRIEND_DATA_RELAY_TIMEOUT_MS'] = '1234';
    expect(getFriendDataTimeoutMs()).toBe(1234);
  } finally { delete process.env['SB_FRIEND_DATA_RELAY_TIMEOUT_MS']; }
});

test('the relay channel is closed on registry rollback', () => {
  const closed: string[] = [];
  class FakeBC {
    constructor(public name: string) {}
    postMessage() {}
    addEventListener() {}
    removeEventListener() {}
    close() { closed.push(this.name); }
  }
  const registry = createRegistry();
  makeFriendsClient(undefined, registry, FakeBC as never);
  expect(registry.size()).toBe(1);
  registry.rollbackAll();
  expect(closed).toEqual([RELAY_CHANNEL]);
});

/** Resolves 'still pending' instead of hanging the run if `p` never settles. */
async function within<T>(p: Promise<T>, ms = 2000): Promise<T | 'still pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<'still pending'>((r) => { timer = setTimeout(() => r('still pending'), ms); });
  try { return await Promise.race([p, guard]); } finally { clearTimeout(timer); }
}

test('getFriendData caps deadlineAt at the caller deadline', async () => {
  const fake = new BroadcastChannel(RELAY_CHANNEL);
  const got: number[] = [];
  fake.addEventListener('message', (ev: MessageEvent) => {
    const m = ev.data as { kind?: string; requestId?: number; deadlineAt?: number } | undefined;
    if (m?.kind !== 'get-friend-data') return;
    got.push(m.deadlineAt!);
    fake.postMessage({ kind: 'friend-data-ok', requestId: m.requestId, outcome: { ok: false, code: 'sb_not_a_friend' } });
  });
  const registry = createRegistry();
  try {
    const client = makeFriendsClient(undefined, registry);
    const before = Date.now();
    expect(await within(client.getFriendData(FRIEND_ID, before + 1_000))).toEqual({ ok: false, code: 'sb_not_a_friend' });
    expect(await within(client.getFriendData(FRIEND_ID, before + 60_000))).toEqual({ ok: false, code: 'sb_not_a_friend' });
    expect(got[0]).toBe(before + 1_000);
    expect(got[1]!).toBeGreaterThanOrEqual(before + 30_000);
    expect(got[1]!).toBeLessThanOrEqual(Date.now() + 30_000);
  } finally {
    fake.close();
    registry.rollbackAll();
  }
});
