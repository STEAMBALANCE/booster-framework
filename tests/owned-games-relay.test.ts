import { test, expect } from 'bun:test';
import { handleGetOwnedGames, OWNED_GAMES_STORE_TIMEOUT_MS } from '../src/relay/owned-games';

function fakeBc() { const posted: any[] = []; return { posted, bc: { postMessage: (m: any) => posted.push(m) } as any }; }

test('handleGetOwnedGames posts mapped games without prices when includePrices=false', async () => {
  (globalThis as any).window = { collectionStore: { allGamesCollection: { allApps: [
    { appid: 730, display_name: 'CS2', app_type: 1, minutes_playtime_forever: 10 },
  ] } } };
  const { posted, bc } = fakeBc();
  await handleGetOwnedGames({ kind: 'get-owned-games', requestId: 5, includePrices: false }, bc);
  expect(posted.length).toBe(1);
  expect(posted[0].kind).toBe('owned-games-ok');
  expect(posted[0].requestId).toBe(5);
  expect(posted[0].result.ready).toBe(true);
  expect(posted[0].result.pricesIncluded).toBe(false);
  expect(posted[0].result.games[0].appid).toBe(730);
  expect(posted[0].result.games[0].price).toBeUndefined();
});

test('handleGetOwnedGames attaches prices + currency when includePrices=true', async () => {
  (globalThis as any).window = {
    collectionStore: { allGamesCollection: { allApps: [{ appid: 244210, display_name: 'AC', app_type: 1, minutes_playtime_forever: 1 }] } },
    StoreItemCache: {
      m_setUnavailableApps: new Set(), m_setUnavailableDueToCountryRestrictionApps: new Set(), m_mapAppsInFlight: new Map(),
      HintLoadStoreApps: async () => {},
      GetApp: () => ({ m_strName: 'AC', m_bIsFree: false, m_BestPurchaseOption: { final_price_in_cents: '130000', formatted_final_price: '1 300,00₸' } }),
    },
  };
  const { posted, bc } = fakeBc();
  await handleGetOwnedGames({ kind: 'get-owned-games', requestId: 6, includePrices: true }, bc);
  expect(posted[0].requestId).toBe(6);
  expect(posted[0].result.pricesIncluded).toBe(true);
  expect(posted[0].result.games[0].price.finalMinor).toBe(130000);
  expect(posted[0].result.currency).toBe('KZT');
});

function tagWindow(tagsByApp: Record<number, number[]>, calls: any[] = []) {
  const apps = Object.keys(tagsByApp).map((k) => ({ appid: Number(k), display_name: 'G' + k, app_type: 1, minutes_playtime_forever: 1 }));
  (globalThis as any).window = {
    collectionStore: { allGamesCollection: { allApps: apps } },
    StoreItemCache: {
      m_setUnavailableApps: new Set(), m_setUnavailableDueToCountryRestrictionApps: new Set(), m_mapAppsInFlight: new Map(),
      HintLoadStoreApps: async (ids: number[], req: any) => { calls.push({ ids, req }); },
      GetApp: (id: number) => ({ m_strName: 'G', m_bIsFree: false, m_rgStoreTagIDs: tagsByApp[id], m_BestPurchaseOption: { final_price_in_cents: '100', formatted_final_price: '$1.00' } }),
    },
  };
}

test('includeTags attaches tags and tagNames', async () => {
  tagWindow({ 10: [19, 1663] });
  const { posted, bc } = fakeBc();
  const deps = { fetchTagNames: async () => new Map([[19, 'Action'], [1663, 'FPS'], [5, 'Unused']]) };
  await handleGetOwnedGames({ kind: 'get-owned-games', requestId: 1, includePrices: false, includeTags: true }, bc, deps);
  expect(posted[0].result.games[0].tags).toEqual([19, 1663]);
  expect(posted[0].result.tagNames).toEqual({ '19': 'Action', '1663': 'FPS' });
});

test('includeTags=false leaves tags and tagNames undefined', async () => {
  tagWindow({ 10: [19] });
  const { posted, bc } = fakeBc();
  let called = false;
  const deps = { fetchTagNames: async () => { called = true; return new Map<number, string>(); } };
  await handleGetOwnedGames({ kind: 'get-owned-games', requestId: 2, includePrices: true }, bc, deps);
  expect(posted[0].result.games[0].tags).toBeUndefined();
  expect(posted[0].result.tagNames).toBeUndefined();
  expect(called).toBe(false);
});

test('tag-name failure keeps tags, tagNames is {}', async () => {
  tagWindow({ 10: [19] });
  const { posted, bc } = fakeBc();
  const deps = { fetchTagNames: () => Promise.reject(new Error('boom')) };
  await handleGetOwnedGames({ kind: 'get-owned-games', requestId: 3, includePrices: false, includeTags: true }, bc, deps);
  expect(posted[0].result.games[0].tags).toEqual([19]);
  expect(posted[0].result.tagNames).toEqual({});
  expect(posted[0].result.ready).toBe(true);
});

test('tag names are fetched in parallel with the store load', async () => {
  const calls: any[] = [];
  tagWindow({ 10: [19] }, calls);
  const { posted, bc } = fakeBc();
  let release!: (m: Map<number, string>) => void;
  const gate = new Promise<Map<number, string>>((r) => { release = r; });
  let namesRequested = false;
  const deps = { fetchTagNames: () => { namesRequested = true; return gate; } };
  const p = handleGetOwnedGames({ kind: 'get-owned-games', requestId: 4, includePrices: false, includeTags: true }, bc, deps);
  await new Promise((r) => setTimeout(r, 20));
  expect(namesRequested).toBe(true);
  expect(calls.length).toBe(1);
  expect(posted.length).toBe(0);
  release(new Map([[19, 'Action']]));
  await p;
  expect(posted[0].result.tagNames).toEqual({ '19': 'Action' });
});

test('includePrices + includeTags makes one HintLoadStoreApps call', async () => {
  const calls: any[] = [];
  tagWindow({ 10: [19], 11: [] }, calls);
  const { posted, bc } = fakeBc();
  const deps = { fetchTagNames: async () => new Map([[19, 'Action']]) };
  await handleGetOwnedGames({ kind: 'get-owned-games', requestId: 5, includePrices: true, includeTags: true }, bc, deps);
  expect(calls.length).toBe(1);
  expect(calls[0].req.include_tag_count).toBe(20);
  expect(posted[0].result.games[0].price).toBeDefined();
  expect(posted[0].result.games.map((g: any) => g.tags)).toEqual([[19], []]);
});

/** Resolves 'still pending' instead of hanging the run if `p` never settles. */
async function within<T>(p: Promise<T>, ms = 2000): Promise<T | 'still pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<'still pending'>((r) => { timer = setTimeout(() => r('still pending'), ms); });
  try { return await Promise.race([p, guard]); } finally { clearTimeout(timer); }
}

test('store timeout constant leaves room inside the 20 s Main wait', () => {
  expect(OWNED_GAMES_STORE_TIMEOUT_MS).toBe(14_000);
});

test('a hung store load still posts ready:true; apps still loading get no price and no tags', async () => {
  const g = globalThis as any;
  const origWindow = g.window;
  try {
    const inflight = new Map<number, unknown>();
    g.window = {
      collectionStore: { allGamesCollection: { allApps: [
        { appid: 10, display_name: 'Loaded', app_type: 1, minutes_playtime_forever: 1 },
        { appid: 11, display_name: 'Pending', app_type: 1, minutes_playtime_forever: 1 },
      ] } },
      StoreItemCache: {
        m_setUnavailableApps: new Set(), m_setUnavailableDueToCountryRestrictionApps: new Set(), m_mapAppsInFlight: inflight,
        HintLoadStoreApps: () => { inflight.set(11, { dataRequest: {} }); return new Promise(() => {}); },
        GetApp: (id: number) => (id === 10
          ? { m_strName: 'Loaded', m_bIsFree: false, m_rgStoreTagIDs: [19], m_BestPurchaseOption: { final_price_in_cents: '100', formatted_final_price: '$1.00' } }
          : { m_strName: 'Pending' }),
      },
    };
    const { posted, bc } = fakeBc();
    const deps = { fetchTagNames: async () => new Map([[19, 'Action']]), storeTimeoutMs: 30 };
    const done = await within(handleGetOwnedGames({ kind: 'get-owned-games', requestId: 7, includePrices: true, includeTags: true }, bc, deps));
    expect(done).not.toBe('still pending');
    const r = posted[0].result;
    expect(r.ready).toBe(true);
    expect(r.games[0].price.finalMinor).toBe(100);
    expect(r.games[0].tags).toEqual([19]);
    expect(r.games[1].price).toBeUndefined();
    expect('tags' in r.games[1]).toBe(false);
    expect(r.tagNames).toEqual({ '19': 'Action' });
    expect(r.currency).toBe('USD');
  } finally { g.window = origWindow; }
});

test('a hung tag-name fetch still posts; tagNames is {}', async () => {
  const g = globalThis as any;
  const origWindow = g.window;
  try {
    tagWindow({ 10: [19] });
    const { posted, bc } = fakeBc();
    const deps = { fetchTagNames: () => new Promise<Map<number, string>>(() => {}), storeTimeoutMs: 30 };
    const done = await within(handleGetOwnedGames({ kind: 'get-owned-games', requestId: 8, includePrices: false, includeTags: true }, bc, deps));
    expect(done).not.toBe('still pending');
    expect(posted[0].result.ready).toBe(true);
    expect(posted[0].result.games[0].tags).toEqual([19]);
    expect(posted[0].result.tagNames).toEqual({});
  } finally { g.window = origWindow; }
});
