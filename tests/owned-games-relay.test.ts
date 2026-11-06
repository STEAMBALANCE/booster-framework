import { test, expect } from 'bun:test';
import { handleGetOwnedGames } from '../src/relay/owned-games';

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
