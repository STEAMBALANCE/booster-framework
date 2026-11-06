import { test, expect } from 'bun:test';
import {
  createFriendDataCollector,
  FRIEND_DATA_CACHE_TTL_MS,
  FRIEND_DATA_JOB_DEADLINE_MS,
  FRIEND_PROFILE_TIMEOUT_MS,
  type FriendDataDeps,
} from '../src/friends/data';
import type { FriendOwnedGame } from '../src/friends/library';
import type { FriendDataOutcome, FriendSummary } from '../src/friends/types';
import type { StoreData } from '../src/steam-internals/library-prices';
import type { PlayerLink } from '../src/steam-internals/player-link';

const A = '76561198000000001';
const B = '76561198000000002';
const STRANGER = '76561198000000099';
const T0 = 1_700_000_000_000;

type Owned = { visible: boolean; games: FriendOwnedGame[] };

function summary(steamId: string, accountId: number): FriendSummary {
  return { steamId, accountId, personaName: 'Alex', avatarUrl: 'https://cdn.example/a_full.jpg', status: 'online' };
}

const CS2: FriendOwnedGame = { appid: 730, name: 'Counter-Strike 2', playtimeForeverMinutes: 1260 };

/** Fake deps with per-dependency call counters; `over` replaces the default
 *  behaviour while the counter still ticks. */
function makeFake(over: {
  isCmConnected?: () => boolean | undefined;
  isFriendsListReady?: () => boolean;
  fetchPlayerLinks?: (ids: string[]) => Promise<Map<string, PlayerLink>>;
  fetchLevel?: (accountId: number) => Promise<number | undefined>;
  fetchOwnedGames?: (id: string) => Promise<Owned>;
  loadStoreData?: (appids: number[], want: { prices: boolean; tags: boolean }) => Promise<StoreData>;
  fetchTagNames?: () => Promise<Map<number, string>>;
  jobDeadlineMs?: number;
} = {}) {
  const calls = { cm: 0, ready: 0, find: 0, links: 0, level: 0, owned: 0, store: 0, names: 0 };
  const clock = { t: T0 };
  const friends = new Map([[A, summary(A, 39734273)], [B, summary(B, 39734274)]]);
  let storeArgs: unknown[] = [];
  let storeOpts: { timeoutMs?: number } | undefined;
  const deps: FriendDataDeps = {
    now: () => clock.t,
    isCmConnected: () => { calls.cm++; return over.isCmConnected ? over.isCmConnected() : true; },
    isFriendsListReady: () => { calls.ready++; return over.isFriendsListReady ? over.isFriendsListReady() : true; },
    findFriend: (id) => { calls.find++; return friends.get(id); },
    fetchPlayerLinks: async (ids) => {
      calls.links++;
      if (over.fetchPlayerLinks) return over.fetchPlayerLinks(ids);
      return new Map([[ids[0]!, { createdAt: 1325376000, visibility: 3 }]]);
    },
    fetchLevel: async (accountId) => { calls.level++; return over.fetchLevel ? over.fetchLevel(accountId) : 42; },
    fetchOwnedGames: async (id) => {
      calls.owned++;
      return over.fetchOwnedGames ? over.fetchOwnedGames(id) : { visible: true, games: [CS2] };
    },
    loadStoreData: async (appids, want, opts) => {
      calls.store++;
      storeArgs = [appids, want];
      storeOpts = opts;
      if (over.loadStoreData) return over.loadStoreData(appids, want);
      return { prices: new Map([[730, { isFree: true, finalMinor: 0 }]]), tags: new Map([[730, [1663]]]) };
    },
    fetchTagNames: async () => {
      calls.names++;
      return over.fetchTagNames ? over.fetchTagNames() : new Map([[1663, 'FPS'], [9, 'Strategy']]);
    },
    jobDeadlineMs: over.jobDeadlineMs,
  };
  const steamCalls = () => calls.links + calls.level + calls.owned + calls.store + calls.names;
  return { deps, calls, clock, steamCalls, storeArgs: () => storeArgs, storeOpts: () => storeOpts, collect: createFriendDataCollector(deps) };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

/** Resolves 'still pending' instead of hanging the run if `p` never settles. */
async function within<T>(p: Promise<T>, ms = 1000): Promise<T | 'still pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<'still pending'>((r) => { timer = setTimeout(() => r('still pending'), ms); });
  try { return await Promise.race([p, guard]); } finally { clearTimeout(timer); }
}

function okData(r: FriendDataOutcome) {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r;
}

test('constants match the contract budgets', () => {
  expect(FRIEND_DATA_CACHE_TTL_MS).toBe(300_000);
  expect(FRIEND_DATA_JOB_DEADLINE_MS).toBe(25_000);
});

test('invalid id -> sb_invalid_steam_id, deps not called', async () => {
  const f = makeFake();
  for (const id of ['', 'abc', '7656119800000000', '765611980000000011', '12345678901234567', ' 76561198000000001']) {
    expect(await f.collect(id)).toEqual({ ok: false, code: 'sb_invalid_steam_id' });
  }
  expect(f.calls.cm + f.calls.ready + f.calls.find + f.steamCalls()).toBe(0);
});

test('CM disconnected -> sb_steam_offline', async () => {
  const f = makeFake({ isCmConnected: () => false });
  expect(await f.collect(A)).toEqual({ ok: false, code: 'sb_steam_offline' });
  expect(f.steamCalls()).toBe(0);
});

test('CM state unknown does not block the collection', async () => {
  const f = makeFake({ isCmConnected: () => undefined });
  expect((await f.collect(A)).ok).toBe(true);
});

test('list not ready -> sb_steam_offline', async () => {
  const f = makeFake({ isFriendsListReady: () => false });
  expect(await f.collect(A)).toEqual({ ok: false, code: 'sb_steam_offline' });
  expect(f.steamCalls()).toBe(0);
});

test('stranger -> sb_not_a_friend', async () => {
  const f = makeFake();
  expect(await f.collect(STRANGER)).toEqual({ ok: false, code: 'sb_not_a_friend' });
  expect(f.steamCalls()).toBe(0);
});

test('visible library: level, account age, games with tags, prices and tag names', async () => {
  const f = makeFake();
  const r = okData(await f.collect(A));
  expect(r.capturedAt).toBe(T0);
  expect(r.data).toEqual({
    steamId: A,
    accountId: 39734273,
    personaName: 'Alex',
    avatarUrl: 'https://cdn.example/a_full.jpg',
    level: 42,
    createdAt: 1325376000,
    library: {
      visible: true,
      tagNames: { '1663': 'FPS' },
      games: [{ appid: 730, name: 'Counter-Strike 2', playtimeForeverMinutes: 1260, tags: [1663], price: { isFree: true, finalMinor: 0 } }],
    },
  });
  expect(r.data.library.games[0]!.tags).toEqual([1663]);
  expect(f.storeArgs()).toEqual([[730], { prices: true, tags: true }]);
  expect(f.calls.names).toBe(1);
});

test('currency comes from the first formatted price', async () => {
  const f = makeFake({
    fetchOwnedGames: async () => ({
      visible: true,
      games: [CS2, { appid: 570, name: 'Dota 2', playtimeForeverMinutes: 5 }, { appid: 440, name: 'TF2', playtimeForeverMinutes: 7 }],
    }),
    loadStoreData: async () => ({
      prices: new Map([
        [730, { isFree: true, finalMinor: 0 }],
        [570, { isFree: false, finalMinor: 999, originalMinor: 1999, formattedFinal: '$9.99' }],
        [440, { isFree: false, finalMinor: 500, formattedFinal: '5,00 EUR' }],
      ]),
      tags: new Map(),
    }),
  });
  const r = okData(await f.collect(A));
  expect(r.data.library.currency).toBe('USD');
  expect(r.data.library.games[1]!.price).toEqual({ isFree: false, finalMinor: 999, originalMinor: 1999, formattedFinal: '$9.99' });
  expect('tags' in r.data.library.games[0]!).toBe(false);
});

test('private profile -> ok with level, no createdAt, hidden library, no store load', async () => {
  const f = makeFake({
    fetchPlayerLinks: async (ids) => new Map([[ids[0]!, { createdAt: undefined, visibility: 1 }]]),
    fetchLevel: async () => 12,
    fetchOwnedGames: async () => ({ visible: false, games: [] }),
  });
  const r = okData(await f.collect(A));
  expect(r.data.createdAt).toBeUndefined();
  expect(r.data.level).toBe(12);
  expect(r.data.library).toEqual({ visible: false, tagNames: {}, games: [] });
  expect(f.calls.store).toBe(0);
  expect(f.calls.names).toBe(0);
});

test('visible but empty library skips the store load', async () => {
  const f = makeFake({ fetchOwnedGames: async () => ({ visible: true, games: [] }) });
  const r = okData(await f.collect(A));
  expect(r.data.library).toEqual({ visible: true, tagNames: {}, games: [] });
  expect(f.calls.store).toBe(0);
});

test('tag names failure -> empty tagNames, games keep their tags', async () => {
  const f = makeFake({ fetchTagNames: async () => { throw new Error('boom'); } });
  const r = okData(await f.collect(A));
  expect(r.data.library.tagNames).toEqual({});
  expect(r.data.library.games[0]!.tags).toEqual([1663]);
});

test('cache: a repeat within 5 min reuses the result and its capturedAt', async () => {
  const f = makeFake();
  const first = okData(await f.collect(A));
  f.clock.t += 60_000;
  const second = okData(await f.collect(A));
  expect(f.calls.owned).toBe(1);
  expect(second.capturedAt).toBe(first.capturedAt);
  expect(second).toEqual(first);

  f.clock.t = first.capturedAt + 300_001;
  const third = okData(await f.collect(A));
  expect(f.calls.owned).toBe(2);
  expect(third.capturedAt).toBe(first.capturedAt + 300_001);
});

test('concurrent calls for one friend share one collection', async () => {
  // A failure is never cached, so only the in-flight sharing can keep this to one collection.
  const f = makeFake({ fetchOwnedGames: async () => { throw new Error('sb_steam_error: GetOwnedGames eresult 2'); } });
  const [r1, r2] = await Promise.all([within(f.collect(A)), within(f.collect(A))]);
  expect(f.calls.owned).toBe(1);
  expect(r1).toEqual({ ok: false, code: 'sb_steam_error', message: 'GetOwnedGames eresult 2' });
  expect(r2).toBe(r1);
  await within(f.collect(A));
  expect(f.calls.owned).toBe(2);
});

test('serial queue: the next friend waits for the running collection', async () => {
  const gate = deferred<Owned>();
  const f = makeFake({ fetchOwnedGames: (id) => (id === A ? gate.promise : Promise.resolve({ visible: true, games: [CS2] })) });
  const pA = f.collect(A);
  const pB = f.collect(B);
  await flush();
  expect(f.calls.owned).toBe(1);

  gate.resolve({ visible: true, games: [CS2] });
  expect(await within(pA)).toMatchObject({ ok: true });
  expect(await within(pB)).toMatchObject({ ok: true });
  expect(f.calls.owned).toBe(2);
});

test('hung job is abandoned at the job deadline and frees the queue', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const late = deferred<Owned>();
    const f = makeFake({
      jobDeadlineMs: 20,
      fetchOwnedGames: (id) => (id === A ? late.promise : Promise.resolve({ visible: true, games: [CS2] })),
    });
    const pA = f.collect(A);
    const pB = f.collect(B);
    expect(await within(pA)).toEqual({ ok: false, code: 'sb_collection_timeout' });
    expect(await within(pB)).toMatchObject({ ok: true });
    expect(f.calls.owned).toBe(2);

    // The abandoned call settling late (even by rejecting) is swallowed and never cached.
    late.reject(new Error('sb_steam_error: GetOwnedGames eresult 2'));
    await flush();
    await flush();
    expect(unhandled).toEqual([]);
    const again = f.collect(A);
    await flush();
    expect(f.calls.owned).toBe(3);
    expect(await within(again)).toMatchObject({ ok: false, code: 'sb_steam_error' });
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('stale job is skipped without Steam calls', async () => {
  const f = makeFake();
  expect(await f.collect(A, T0 - 1)).toEqual({ ok: false, code: 'sb_collection_timeout' });
  expect(f.steamCalls()).toBe(0);
});

test('a queued job whose deadline passed while waiting is skipped', async () => {
  const gate = deferred<Owned>();
  const f = makeFake({ fetchOwnedGames: (id) => (id === A ? gate.promise : Promise.resolve({ visible: true, games: [CS2] })) });
  const pA = f.collect(A);
  const pB = f.collect(B, T0 + 1000);
  await flush();
  f.clock.t = T0 + 2000;
  gate.resolve({ visible: true, games: [CS2] });
  expect(await within(pA)).toMatchObject({ ok: true });
  expect(await within(pB)).toEqual({ ok: false, code: 'sb_collection_timeout' });
  expect(f.calls.owned).toBe(1);
});

test('a later caller sharing a queued collection extends its deadline', async () => {
  const gate = deferred<Owned>();
  const f = makeFake({ fetchOwnedGames: (id) => (id === A ? gate.promise : Promise.resolve({ visible: true, games: [CS2] })) });
  const pA = f.collect(A);
  const pB1 = f.collect(B, T0 + 1000);
  const pB2 = f.collect(B, T0 + 5000);
  await flush();
  f.clock.t = T0 + 2000;
  gate.resolve({ visible: true, games: [CS2] });
  expect(await within(pA)).toMatchObject({ ok: true });
  const rB1 = await within(pB1);
  expect(rB1).toMatchObject({ ok: true });
  expect(await within(pB2)).toEqual(rB1);
  expect(f.calls.owned).toBe(2);
});

test('sb_steam_error -> outcome sb_steam_error, not cached', async () => {
  const f = makeFake({ fetchOwnedGames: async () => { throw new Error('sb_steam_error: GetOwnedGames eresult 2'); } });
  const r = await f.collect(A);
  expect(r).toEqual({ ok: false, code: 'sb_steam_error', message: 'GetOwnedGames eresult 2' });
  await f.collect(A);
  expect(f.calls.owned).toBe(2);
});

test('an unexpected throw maps to sb_steam_error, not cached', async () => {
  const f = makeFake({ fetchPlayerLinks: async () => { throw new TypeError('bad shape'); } });
  const r = await f.collect(A);
  expect(r).toEqual({ ok: false, code: 'sb_steam_error', message: 'bad shape' });
  await f.collect(A);
  expect(f.calls.links).toBe(2);
});

const never = <T>() => new Promise<T>(() => {});

function settled<T>(r: T | 'still pending'): T {
  if (r === 'still pending') throw new Error('collection did not settle');
  return r;
}

test('profile stage bound is 10 s', () => {
  expect(FRIEND_PROFILE_TIMEOUT_MS).toBe(10_000);
});

test('a hung store stage degrades to games without price or tags, not a timeout', async () => {
  const f = makeFake({ jobDeadlineMs: 400, loadStoreData: () => never<StoreData>() });
  const r = okData(settled(await within(f.collect(A), 2000)));
  expect(r.data.level).toBe(42);
  expect(r.data.library.visible).toBe(true);
  expect(r.data.library.games).toEqual([{ appid: 730, name: 'Counter-Strike 2', playtimeForeverMinutes: 1260 }]);
  expect(r.data.library.tagNames).toEqual({});
});

test('the store stage gets the job time left minus a margin', async () => {
  const f = makeFake();
  okData(await f.collect(A));
  expect(f.storeOpts()).toEqual({ timeoutMs: FRIEND_DATA_JOB_DEADLINE_MS - 1_500 });
  const g = makeFake({ jobDeadlineMs: 400 });
  okData(await g.collect(A));
  expect(g.storeOpts()).toEqual({ timeoutMs: 300 });
  const h = makeFake();
  okData(await h.collect(A, T0 + 2_000));
  expect(h.storeOpts()).toEqual({ timeoutMs: 1_500 });
});

test('a degraded result (store stage timed out) is not cached', async () => {
  let hang = true;
  const f = makeFake({
    jobDeadlineMs: 400,
    loadStoreData: () => (hang ? never<StoreData>() : Promise.resolve({ prices: new Map(), tags: new Map([[730, [1663]]]) })),
  });
  okData(settled(await within(f.collect(A), 2000)));
  hang = false;
  const second = okData(settled(await within(f.collect(A), 2000)));
  expect(f.calls.store).toBe(2);
  expect(second.data.library.games[0]!.tags).toEqual([1663]);
});

test('a store load that reports timedOut is not cached', async () => {
  const f = makeFake({ loadStoreData: async () => ({ prices: new Map(), tags: new Map(), timedOut: true }) });
  okData(await f.collect(A));
  okData(await f.collect(A));
  expect(f.calls.owned).toBe(2);
});

test('hung player links and level degrade to undefined, not a timeout, and are not cached', async () => {
  const f = makeFake({ jobDeadlineMs: 400, fetchPlayerLinks: () => never(), fetchLevel: () => never() });
  const r = okData(settled(await within(f.collect(A), 2000)));
  expect(r.data.createdAt).toBeUndefined();
  expect(r.data.level).toBeUndefined();
  expect(r.data.library.games[0]!.tags).toEqual([1663]);
  await within(f.collect(A), 2000);
  expect(f.calls.owned).toBe(2);
});

test('a hung tag-name fetch keeps tags and prices, tagNames {}, and is not cached', async () => {
  const f = makeFake({ jobDeadlineMs: 400, fetchTagNames: () => never() });
  const r = okData(settled(await within(f.collect(A), 2000)));
  expect(r.data.library.tagNames).toEqual({});
  expect(r.data.library.games[0]!.tags).toEqual([1663]);
  expect(r.data.library.games[0]!.price).toEqual({ isFree: true, finalMinor: 0 });
  await within(f.collect(A), 2000);
  expect(f.calls.owned).toBe(2);
});

test('a job runs no longer than its caller deadline', async () => {
  const f = makeFake({ fetchOwnedGames: () => never<Owned>() });
  expect(await within(f.collect(A, T0 + 50), 2000)).toEqual({ ok: false, code: 'sb_collection_timeout' });
});

test('a caller joining a running job extends its deadline', async () => {
  const gate = deferred<Owned>();
  const f = makeFake({ fetchOwnedGames: () => gate.promise });
  const p1 = f.collect(A, T0 + 50);
  await flush();
  const p2 = f.collect(A, T0 + 5_000);
  await new Promise((r) => setTimeout(r, 120));
  gate.resolve({ visible: true, games: [CS2] });
  const r1 = await within(p1, 2000);
  expect(r1).toMatchObject({ ok: true });
  expect(await within(p2, 2000)).toBe(r1);
  expect(f.calls.owned).toBe(1);
});
