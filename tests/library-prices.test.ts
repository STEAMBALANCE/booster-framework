import { test, expect } from 'bun:test';
import { loadLibraryPrices, loadStoreData, STORE_TAG_COUNT } from '../src/steam-internals/library-prices';

function fakeSic(opts: {
  byId: Record<number, any>;
  unavailable?: number[];
  region?: number[];
  inflight?: Map<number, unknown>;
  /** Replaces the HintLoadStoreApps outcome (e.g. a promise that never settles). */
  hint?: (ids: number[], req: any) => Promise<unknown>;
}) {
  const hinted: number[][] = [];
  const requests: any[] = [];
  (globalThis as any).window = { StoreItemCache: {
    m_setUnavailableApps: new Set(opts.unavailable ?? []),
    m_setUnavailableDueToCountryRestrictionApps: new Set(opts.region ?? []),
    m_mapAppsInFlight: opts.inflight ?? new Map(),
    HintLoadStoreApps: async (ids: number[], req: any) => {
      hinted.push(ids); requests.push(req);
      if (opts.hint) await opts.hint(ids, req);
    },
    GetApp: (id: number) => opts.byId[id],
  } };
  return { hinted, requests };
}

/** Resolves 'still pending' instead of hanging the run if `p` never settles. */
async function within<T>(p: Promise<T>, ms = 1000): Promise<T | 'still pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<'still pending'>((r) => { timer = setTimeout(() => r('still pending'), ms); });
  try { return await Promise.race([p, guard]); } finally { clearTimeout(timer); }
}

function storeData(r: Awaited<ReturnType<typeof loadStoreData>> | 'still pending') {
  if (r === 'still pending') throw new Error('loadStoreData did not settle');
  return r;
}

test('maps a paid app to GamePrice from m_BestPurchaseOption (raw fields, Valve-bug-safe)', async () => {
  fakeSic({ byId: { 244210: { m_strName: 'Assetto Corsa', m_bIsFree: false, m_BestPurchaseOption: {
    final_price_in_cents: '130000', original_price_in_cents: '520000', discount_pct: 75,
    formatted_final_price: '1 300,00₸', formatted_original_price: '5 200,00₸',
  } } } });
  const m = await loadLibraryPrices([244210]);
  expect(m.get(244210)).toEqual({
    isFree: false, finalMinor: 130000, originalMinor: 520000, discountPct: 75,
    formattedFinal: '1 300,00₸', formattedOriginal: '5 200,00₸',
  });
});

test('free app → isFree, finalMinor 0', async () => {
  fakeSic({ byId: { 730: { m_strName: 'CS2', m_bIsFree: true, m_BestPurchaseOption: {} } } });
  expect((await loadLibraryPrices([730])).get(730)).toEqual({ isFree: true, finalMinor: 0,
    originalMinor: undefined, discountPct: undefined, formattedFinal: undefined, formattedOriginal: undefined });
});

test('unavailable + region-restricted apps are flagged', async () => {
  fakeSic({ byId: {}, unavailable: [622590], region: [99999] });
  const m = await loadLibraryPrices([622590, 99999]);
  expect(m.get(622590)).toEqual({ isFree: false, unavailable: true });
  expect(m.get(99999)).toEqual({ isFree: false, regionRestricted: true });
});

test('clears malformed in-flight entries before hinting', async () => {
  const inflight = new Map<number, unknown>([[1, { dataRequest: undefined }], [2, { dataRequest: {} }]]);
  fakeSic({ byId: {}, inflight });
  await loadLibraryPrices([1]);
  expect(inflight.has(1)).toBe(false); // malformed dropped
  expect(inflight.has(2)).toBe(true);  // valid kept
});

test('isFree dominates: m_bIsFree true forces finalMinor 0 even if a price is present', async () => {
  fakeSic({ byId: { 12345: { m_strName: 'Weird', m_bIsFree: true, m_BestPurchaseOption: { final_price_in_cents: '100' } } } });
  const p = (await loadLibraryPrices([12345])).get(12345);
  expect(p?.isFree).toBe(true);
  expect(p?.finalMinor).toBe(0);
});

test('loadStoreData with tags requests include_tag_count 20 and maps m_rgStoreTagIDs', async () => {
  const { requests } = fakeSic({ byId: { 220: { m_rgStoreTagIDs: [1663, 19, 3942] } } });
  const r = await loadStoreData([220], { prices: true, tags: true });
  expect(requests[0].include_tag_count).toBe(20);
  expect(r.tags.get(220)).toEqual([1663, 19, 3942]);
});

test('loadLibraryPrices does not request tags', async () => {
  const { requests } = fakeSic({ byId: { 220: {} } });
  await loadLibraryPrices([220]);
  expect(requests[0].include_tag_count).toBeUndefined();
});

test('tags are capped at STORE_TAG_COUNT', async () => {
  fakeSic({ byId: { 1: { m_rgStoreTagIDs: Array.from({ length: 25 }, (_, i) => i + 1) } } });
  const r = await loadStoreData([1], { prices: false, tags: true });
  expect(r.tags.get(1)).toEqual(Array.from({ length: STORE_TAG_COUNT }, (_, i) => i + 1));
});

test('delisted app gets []', async () => {
  fakeSic({ byId: {}, unavailable: [999], region: [997] });
  const r = await loadStoreData([999, 997], { prices: false, tags: true });
  expect(r.tags.get(999)).toEqual([]);
  expect(r.tags.get(997)).toEqual([]);
});

test('app missing for unknown reason has no tags entry', async () => {
  fakeSic({ byId: {} });
  const r = await loadStoreData([998], { prices: true, tags: true });
  expect(r.tags.has(998)).toBe(false);
});

test('app without m_rgStoreTagIDs gets []', async () => {
  fakeSic({ byId: { 5: { m_strName: 'X' } } });
  const r = await loadStoreData([5], { prices: false, tags: true });
  expect(r.tags.get(5)).toEqual([]);
});

test('tags-only request skips prices', async () => {
  const { requests } = fakeSic({ byId: { 5: { m_bIsFree: true, m_rgStoreTagIDs: [1] } } });
  const r = await loadStoreData([5], { prices: false, tags: true });
  expect(r.prices.size).toBe(0);
  expect(requests[0].include_all_purchase_options).toBeUndefined();
  expect(requests[0].include_basic_info).toBe(true);
});

test('a hung HintLoadStoreApps is bounded by timeoutMs: apps still in flight get no price and no tags', async () => {
  const inflight = new Map<number, unknown>();
  fakeSic({
    inflight,
    byId: {
      1: { m_bIsFree: false, m_rgStoreTagIDs: [19], m_BestPurchaseOption: { final_price_in_cents: '100', formatted_final_price: '$1.00' } },
      2: { m_strName: 'Stale' },
    },
    // The client registers the apps it still has to load, then never answers.
    hint: (ids) => { for (const id of ids) if (id === 2) inflight.set(id, { dataRequest: {} }); return new Promise(() => {}); },
  });
  const r = storeData(await within(loadStoreData([1, 2], { prices: true, tags: true }, { timeoutMs: 20 })));
  expect(r.prices.get(1)?.finalMinor).toBe(100);
  expect(r.tags.get(1)).toEqual([19]);
  expect(r.prices.has(2)).toBe(false);
  expect(r.tags.has(2)).toBe(false);
  expect(r.timedOut).toBe(true);
});

test('on timeout an item without purchase or tag data gets neither a fake free price nor []', async () => {
  fakeSic({
    byId: {
      3: { m_strName: 'Partial', m_bIsFree: false },
      4: { m_strName: 'Free', m_bIsFree: true },
    },
    unavailable: [5],
    hint: () => new Promise(() => {}),
  });
  const r = storeData(await within(loadStoreData([3, 4, 5], { prices: true, tags: true }, { timeoutMs: 20 })));
  expect(r.prices.has(3)).toBe(false);
  expect(r.tags.has(3)).toBe(false);
  expect(r.prices.get(4)?.isFree).toBe(true);
  expect(r.prices.get(5)).toEqual({ isFree: false, unavailable: true });
  expect(r.tags.get(5)).toEqual([]);
});

test('a store load that finishes within timeoutMs reads like an unbounded one', async () => {
  fakeSic({ byId: { 6: { m_strName: 'NoTags', m_bIsFree: false } } });
  const r = storeData(await within(loadStoreData([6], { prices: true, tags: true }, { timeoutMs: 500 })));
  expect(r.tags.get(6)).toEqual([]);
  expect(r.prices.get(6)?.isFree).toBe(true);
  expect(r.timedOut).toBeUndefined();
});
