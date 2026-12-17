import type { AppContext, InventoryItem, InventoryAppResult, InventoryResult } from '../api/api-types';
import { resolveServiceStub } from './service-stub';
import { resolveViteProtoBufMsgInit } from './vite-modules';
import { ECON_INVENTORY_ROUTE, makeSyntheticEconStub } from './econ-inventory-codec';
import { nativeWarn } from '../native-warn';

export const DEFAULT_INVENTORY_APPS: AppContext[] = [
  { appid: 730, contextid: '2' }, { appid: 570, contextid: '2' }, { appid: 440, contextid: '2' },
  { appid: 252490, contextid: '2' }, { appid: 753, contextid: '6' },
];
// MUST stay well above PAGE_SIZE. When these were equal (both 2000), the
// `fetched >= maxPerApp` guard tripped the instant the first full page landed,
// so the second page was never requested and pagination — though implemented —
// never ran at default options. Card-heavy 753/6 inventories silently lost
// everything past the first 2000 items.
const DEFAULT_MAX_PER_APP = 20000;
// PAGE_SIZE 2000 (≤ the server's 5000 cap from spec §5.3) — keeps each GetItems
// page modest; pagination via more_items/last_assetid handles larger inventories.
const PAGE_SIZE = 2000;

type InventoryStub = { GetInventoryItemsWithDescriptions: (transport: unknown, req: unknown) => Promise<any> };

export interface InventoryDeps {
  resolveStub: () => InventoryStub | undefined | Promise<InventoryStub | undefined>;
  getTransport: () => unknown | undefined;
}

/** Request shape the current-client ServiceMethod stub accepts directly (plain
 *  object). Field names are the protobuf snake_case names. */
interface InventoryRequest {
  steamid: string | undefined;
  appid: number;
  contextid: string;
  get_descriptions: boolean;
  language: string;
  count: number;
  start_assetid?: string;
}

interface Options { apps?: AppContext[]; maxItemsPerApp?: number; includeIcons?: boolean; }

function descKey(d: { classid?: string; instanceid?: string }): string { return `${d.classid}_${d.instanceid}`; }

function mapItems(appid: number, contextid: string, body: any, includeIcons: boolean): InventoryItem[] {
  const descs = new Map<string, any>();
  for (const d of (body.descriptions ?? [])) descs.set(descKey(d), d);
  return (body.assets ?? []).map((a: any) => {
    const d = descs.get(`${a.classid}_${a.instanceid}`) ?? {};
    return {
      appid, contextid, assetid: String(a.assetid), classid: String(a.classid), instanceid: String(a.instanceid),
      amount: Number(a.amount ?? 1),
      marketHashName: d.market_hash_name, marketName: d.market_name, name: d.name, type: d.type,
      marketable: !!d.marketable, tradable: !!d.tradable, marketFeeApp: d.market_fee_app,
      iconUrl: includeIcons ? d.icon_url : undefined,
    } as InventoryItem;
  });
}

/** Pure, dependency-injected core (unit-tested). */
export async function fetchInventoryWithDeps(options: Options, deps: InventoryDeps): Promise<InventoryResult> {
  const apps = options.apps ?? DEFAULT_INVENTORY_APPS;
  const maxPerApp = options.maxItemsPerApp ?? DEFAULT_MAX_PER_APP;
  const includeIcons = !!options.includeIcons;
  const items: InventoryItem[] = [];
  const perApp: InventoryAppResult[] = [];
  let partial = false;

  // Resolution itself can throw (webpack shape changes). Report it per-app
  // rather than letting the caller's catch flatten it to `perApp: []`, which
  // is indistinguishable from "no partitions requested".
  let stub: InventoryStub | undefined;
  let transport: unknown;
  try {
    stub = await deps.resolveStub();
    transport = deps.getTransport();
  } catch (e) {
    const error = `inventory machinery threw: ${String(e)}`;
    nativeWarn(`[sb] ${error}`);
    return { items: [], perApp: apps.map((a) => ({ ...a, fetched: 0, ok: false, error })), partial: true };
  }

  if (!stub || !transport) {
    nativeWarn('[sb] inventory: CM machinery unavailable');
    return { items: [], perApp: apps.map((a) => ({ ...a, fetched: 0, ok: false, error: 'inventory machinery unavailable' })), partial: true };
  }

  // Read the current SteamID64 once, defensively — in production (Main /
  // SharedJSContext) `window.App.m_CurrentUser.strSteamID` is always present;
  // off-client (unit tests) `window` may be undeclared, so guard with typeof.
  let steamId: string | undefined;
  try { steamId = typeof window !== 'undefined' ? (window as any).App?.m_CurrentUser?.strSteamID : undefined; } catch { steamId = undefined; }

  for (const app of apps) {
    let fetched = 0, totalCount: number | undefined, start: string | undefined, ok = true, err: string | undefined;
    try {
      for (;;) {
        // Current-client convention: pass a plain request object straight to the
        // stub (mirrors account-level.ts::cmLevel). The older Steam bundle wrapped
        // it via `Wrap.Init(ReqMsg).Body().set_*()`; that protobuf codegen (with
        // `set_field` setters) is gone in current builds — the message classes now
        // only carry `toObject/fromObject/serializeBinary`, so the setter path
        // silently resolved to nothing and every app reported "machinery unavailable".
        const req: InventoryRequest = {
          steamid: steamId, appid: app.appid, contextid: app.contextid,
          get_descriptions: true, language: 'russian', count: PAGE_SIZE,
        };
        if (start) req.start_assetid = start;
        const resp = await stub.GetInventoryItemsWithDescriptions(transport, req);
        const er = resp.GetEResult(); if (er !== 1) { ok = false; err = `eresult ${er}`; partial = true; break; }
        const body = resp.Body().toObject();
        totalCount = body.total_inventory_count;
        for (const it of mapItems(app.appid, app.contextid, body, includeIcons)) {
          if (fetched >= maxPerApp) { partial = true; break; }
          items.push(it); fetched++;
        }
        if (fetched >= maxPerApp) { if (body.more_items) partial = true; break; }
        if (body.more_items && body.last_assetid) {
          const next = String(body.last_assetid);
          if (next === start) break; // cursor didn't advance — avoid infinite loop
          start = next;
        } else break;
      }
    } catch (e) { ok = false; err = String((e as Error)?.message ?? e); partial = true; }
    perApp.push({ appid: app.appid, contextid: app.contextid, totalCount, fetched, ok, error: err });
  }
  return { items, perApp, partial };
}

/** Production entry: resolve live globals + webpack handles, then delegate.
 *
 *  Resolution notes (verified LIVE against the running Steam client via CDP):
 *  - stub:      the export of the Econ-route module that owns the
 *               `GetInventoryItemsWithDescriptions(transport, request)` method
 *               (an object export, not a class — matched by the method's presence).
 *  - transport: `g_FriendsUIApp.CMInterface.GetServiceTransport()`.
 *
 *  The request is a PLAIN object (protobuf snake_case fields) passed straight to
 *  the stub, and the response exposes `GetEResult()` + `Body().toObject()`. This
 *  is the same call convention `account-level.ts::cmLevel` uses and the only one
 *  the current client supports: the previous `Wrap.Init(ReqMsg).Body().set_*()`
 *  message-builder machinery relied on a protobuf codegen (with `set_field`
 *  setters) that current Steam builds no longer ship — its `ReqMsg`/`Wrap`
 *  handles resolved to nothing, so every app fell into "machinery unavailable". */
/** Steam's own stub when a build exposes it (webpack clients; Vite clients only
 *  re-export it under mods like Millennium). The Vite client keeps the Econ
 *  namespace module-private, so otherwise call the route through Steam's own
 *  CProtoBufMsg with a hand-written codec (econ-inventory-codec.ts). */
async function resolveEconStub(): Promise<InventoryStub | undefined> {
  const real = await resolveServiceStub(ECON_INVENTORY_ROUTE, 'GetInventoryItemsWithDescriptions');
  if (real) return real;
  const init = await resolveViteProtoBufMsgInit();
  return init ? (makeSyntheticEconStub(init) as unknown as InventoryStub) : undefined;
}

export async function fetchInventory(options: Options = {}): Promise<InventoryResult> {
  const deps: InventoryDeps = {
    resolveStub: resolveEconStub,
    getTransport: () => {
      const cm = (window as any).g_FriendsUIApp?.CMInterface;
      try { return typeof cm?.GetServiceTransport === 'function' ? cm.GetServiceTransport() : undefined; } catch { return undefined; }
    },
  };
  try { return await fetchInventoryWithDeps(options, deps); }
  catch (e) {
    // Keep per-app rows: `perApp: []` reads as "nothing was asked for" and
    // hides the reason the run produced no items.
    const error = `inventory failed: ${String(e)}`;
    return { items: [], perApp: (options.apps ?? DEFAULT_INVENTORY_APPS).map((a) => ({ ...a, fetched: 0, ok: false, error })), partial: true };
  }
}
