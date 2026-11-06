import type { GamePrice } from '../api/api-types';
import { nativeWarn } from '../native-warn';
import { settleWithin } from '../bounded';

interface BestPurchaseOption {
  final_price_in_cents?: string;
  original_price_in_cents?: string;
  discount_pct?: number;
  formatted_final_price?: string;
  formatted_original_price?: string;
}
interface StoreItemCacheLike {
  HintLoadStoreApps?: (appids: number[], dataRequest: object) => Promise<unknown>;
  GetApp?: (appid: number) => { m_strName?: string; m_bIsFree?: boolean; m_BestPurchaseOption?: BestPurchaseOption; m_rgStoreTagIDs?: number[] } | undefined;
  m_setUnavailableApps?: Set<number>;
  m_setUnavailableDueToCountryRestrictionApps?: Set<number>;
  m_mapAppsInFlight?: Map<number, { dataRequest?: unknown }>;
}

/** Max tag ids per game, in StoreItem.m_rgStoreTagIDs order (by weight). */
export const STORE_TAG_COUNT = 20;

export interface StoreData {
  prices: Map<number, GamePrice>;
  tags: Map<number, number[]>;
  /** Set when HintLoadStoreApps outlived `timeoutMs`: apps still loading have no entries. */
  timedOut?: boolean;
}

export interface StoreLoadOptions {
  /** Bound on the HintLoadStoreApps wait; unbounded when absent. */
  timeoutMs?: number;
}

/** Appids the cache is still loading; empty when the map is unreadable. */
function inFlightIds(sic: StoreItemCacheLike): Set<number> {
  try {
    const m = sic.m_mapAppsInFlight;
    return m && typeof m.keys === 'function' ? new Set(m.keys()) : new Set();
  } catch { return new Set(); }
}

/** Load current store prices for appids by riding the client's own GetItems
 *  machinery (StoreItemCache → IStoreBrowseService/GetItems, auto-batched at 250).
 *  Returns a map appid → GamePrice. Missing/unknown apps are simply absent.
 *  Never throws. */
export async function loadLibraryPrices(appids: number[]): Promise<Map<number, GamePrice>> {
  return (await loadStoreData(appids, { prices: true, tags: false })).prices;
}

/** Like loadLibraryPrices, optionally also store tag ids (up to STORE_TAG_COUNT per app).
 *  tags: [] = no tags or delisted/region-unavailable; no entry = not loaded. Never throws.
 *  With `opts.timeoutMs`, a load that outlives it returns what is already certain
 *  (`timedOut: true`) instead of waiting on. */
export async function loadStoreData(
  appids: number[], want: { prices: boolean; tags: boolean }, opts: StoreLoadOptions = {},
): Promise<StoreData> {
  const out = new Map<number, GamePrice>();
  const tags = new Map<number, number[]>();
  const result: StoreData = { prices: out, tags };
  const w = typeof window !== 'undefined' ? window : undefined;
  const sic = (w as unknown as { StoreItemCache?: StoreItemCacheLike } | undefined)?.StoreItemCache;
  if (!sic || typeof sic.HintLoadStoreApps !== 'function' || typeof sic.GetApp !== 'function') {
    if (w !== undefined) nativeWarn('[sb] library-prices: StoreItemCache unavailable');
    return result;
  }

  // Defensive: drop malformed in-flight entries (dataRequest === undefined) left
  // by a prior throw; they poison GetPreviousSupersetLoadPromise on the next call.
  try {
    const inflight = sic.m_mapAppsInFlight;
    if (inflight && typeof inflight.delete === 'function') {
      for (const [id, v] of inflight) { if (!v || (v as { dataRequest?: unknown }).dataRequest === undefined) inflight.delete(id); }
    }
  } catch { /* ignore */ }

  const dataRequest: Record<string, boolean | number> = want.prices
    ? {
      include_all_purchase_options: true,
      include_assets: true,
      include_release: true,
      include_basic_info: true,
    }
    : { include_basic_info: true };
  if (want.tags) dataRequest.include_tag_count = STORE_TAG_COUNT;
  let hint: Promise<unknown>;
  try { hint = Promise.resolve(sic.HintLoadStoreApps(appids, dataRequest)).catch(() => undefined); } catch { hint = Promise.resolve(); }
  // A rejection reads whatever loaded.
  let timedOut = false;
  await (opts.timeoutMs === undefined ? hint : settleWithin(hint, opts.timeoutMs, undefined, () => { timedOut = true; }));

  // Timed out = the cache is mid-load. An app still in flight, or one cached
  // earlier with less data than asked for, would read as a fake free price
  // (no purchase option yet) or a fake [] (no tag ids yet): keep only what the
  // cache states outright. Absent = did not load.
  const pending = timedOut ? inFlightIds(sic) : undefined;
  if (timedOut) nativeWarn('[sb] library-prices: store load timed out', { pending: pending!.size, of: appids.length });

  const unavailable = sic.m_setUnavailableApps;
  const region = sic.m_setUnavailableDueToCountryRestrictionApps;

  for (const id of appids) {
    if (pending?.has(id)) continue;
    let item: ReturnType<NonNullable<StoreItemCacheLike['GetApp']>>;
    try { item = sic.GetApp!(id); } catch { item = undefined; }
    if (!item) {
      if (region?.has(id)) {
        if (want.prices) out.set(id, { isFree: false, regionRestricted: true });
        if (want.tags) tags.set(id, []);
      } else if (unavailable?.has(id)) {
        if (want.prices) out.set(id, { isFree: false, unavailable: true });
        if (want.tags) tags.set(id, []);
      }
      continue;
    }
    if (want.tags) {
      const t = item.m_rgStoreTagIDs;
      if (Array.isArray(t)) tags.set(id, t.slice(0, STORE_TAG_COUNT));
      else if (!timedOut) tags.set(id, []);
    }
    if (!want.prices) continue;
    const bpo = item.m_BestPurchaseOption;
    const finalStr = bpo?.final_price_in_cents;
    if (timedOut && !item.m_bIsFree && !finalStr) continue;
    const isFree = !!item.m_bIsFree || !finalStr;
    out.set(id, {
      isFree,
      finalMinor: isFree ? 0 : parseInt(finalStr!, 10),
      originalMinor: bpo?.original_price_in_cents ? parseInt(bpo.original_price_in_cents, 10) : undefined,
      discountPct: bpo?.discount_pct || undefined,
      formattedFinal: bpo?.formatted_final_price,
      formattedOriginal: bpo?.formatted_original_price,
    });
  }
  if (timedOut) result.timedOut = true;
  return result;
}
