// Module resolution for the Vite-built Steam client UI (Steam client 1797451042,
// December 2026, and later). The webpack runtime (`webpackChunksteamui`) is gone:
// the UI is now native ES modules (`library.js` + `chunk~<hash>.js`). There is no
// module registry to walk, but a module URL that the page already loaded maps to
// ONE live module instance, so `import(url)` hands back the same exports Steam
// itself uses, and nothing is evaluated a second time.
//
// Resolution: index every loaded same-origin chunk once by the ServiceMethod
// routes its source contains ("Player.GetOwnedGames#1" → chunk URL), import the
// chunk and pick the export that owns the method. A route that is not in the index
// triggers a re-scan of chunks loaded since the last scan (lazy chunks).
//
// Only chunks that are ALREADY loaded are scanned or imported. Importing a chunk
// Steam has not loaded yet would run its top-level code out of Steam's order.

import { pickExport } from './webpack-modules';

/** `SendMsg(\`Econ.GetInventoryItemsWithDescriptions#1\`` → the route literal. */
const ROUTE_RE = /SendMsg\(`([A-Za-z0-9_]+\.[A-Za-z0-9_]+#\d+)`/g;
/** Source marker of the chunk that defines CProtoBufMsg (+ its init helper). */
const PROTOBUF_MSG_MARKER = 'static InitFromObject(';

export interface ViteDeps {
  /** URLs of the same-origin JS modules the page has loaded so far. */
  loadedChunkUrls(): string[];
  fetchText(url: string): Promise<string>;
  importModule(url: string): Promise<unknown>;
}

interface Index {
  scanned: Set<string>;
  routes: Map<string, string>;
  protobufMsgChunks: string[];
}

let index: Index = { scanned: new Set(), routes: new Map(), protobufMsgChunks: [] };
let scanning: Promise<void> | undefined;

function isViteRuntime(): boolean {
  try {
    if (typeof document === 'undefined') return false;
    for (const s of Array.from(document.scripts)) {
      if (s.type === 'module' || /\/library\.js(\?|$)/.test(s.src)) return true;
    }
    return loadedChunkUrlsLive().some((u) => /\/chunk~[^/]+\.js(\?|$)/.test(u));
  } catch { return false; }
}

function loadedChunkUrlsLive(): string[] {
  const out = new Set<string>();
  try {
    const origin = location.origin;
    const add = (u: string | undefined) => {
      if (!u) return;
      try { const url = new URL(u, location.href); if (url.origin === origin && /\.js$/.test(url.pathname)) out.add(url.href); } catch { /* ignore */ }
    };
    for (const s of Array.from(document.scripts)) add(s.src);
    for (const e of performance.getEntriesByType('resource')) add(e.name);
    for (const l of Array.from(document.querySelectorAll('link[rel="modulepreload"]'))) add((l as HTMLLinkElement).href);
  } catch { /* not in a page */ }
  return [...out];
}

const liveDeps: ViteDeps = {
  loadedChunkUrls: loadedChunkUrlsLive,
  fetchText: async (url) => { const r = await fetch(url); return r.ok ? r.text() : ''; },
  // Non-literal specifier: the bundler leaves it alone and the browser resolves
  // it against the page, returning the already-evaluated module instance.
  importModule: (url) => import(/* @vite-ignore */ url),
};

/** Index chunks loaded since the last scan. One scan at a time; callers share it. */
function scanNewChunks(deps: ViteDeps): Promise<void> {
  if (scanning) return scanning;
  const run = (async () => {
    const fresh = deps.loadedChunkUrls().filter((u) => !index.scanned.has(u));
    await Promise.all(fresh.map(async (url) => {
      let src = '';
      try { src = await deps.fetchText(url); } catch { return; /* retry on the next scan */ }
      index.scanned.add(url);
      for (const m of src.matchAll(ROUTE_RE)) if (!index.routes.has(m[1]!)) index.routes.set(m[1]!, url);
      if (src.includes(PROTOBUF_MSG_MARKER)) index.protobufMsgChunks.push(url);
    }));
  })();
  scanning = run.finally(() => { scanning = undefined; });
  return scanning;
}

/** The export of a loaded chunk that owns `method` for ServiceMethod `route`
 *  (e.g. route 'Player.GetOwnedGames#1', method 'GetOwnedGames'). undefined when
 *  no loaded chunk has the route or the chunk does not export the stub (Steam
 *  keeps some service namespaces module-private, e.g. Econ). Never rejects. */
export async function resolveViteServiceStub(route: string, method: string, deps: ViteDeps = liveDeps): Promise<any | undefined> {
  try {
    let url = index.routes.get(route);
    if (!url) { await scanNewChunks(deps); url = index.routes.get(route); }
    if (!url) return undefined;
    const mod = await deps.importModule(url);
    return pickExport(mod, (v) => !!v && typeof (v as any)[method] === 'function');
  } catch { return undefined; }
}

/** Steam's `initProtoBufMsgForServiceMethod(BodyClass, plainObject)` — wraps a
 *  request body into the CProtoBufMsg that `transport.SendMsg` expects. Matched by
 *  shape, not by its (currently unminified) name. Never rejects. */
export async function resolveViteProtoBufMsgInit(deps: ViteDeps = liveDeps): Promise<((cls: unknown, body: unknown) => unknown) | undefined> {
  try {
    if (index.protobufMsgChunks.length === 0) await scanNewChunks(deps);
    for (const url of index.protobufMsgChunks) {
      const mod = await deps.importModule(url);
      const fn = pickExport(mod, (v) => {
        if (typeof v !== 'function') return false;
        const src = Function.prototype.toString.call(v);
        return src.includes('InitFromObject(') && src.includes('set_debug_source');
      });
      if (fn) return fn as (cls: unknown, body: unknown) => unknown;
    }
  } catch { /* fall through */ }
  return undefined;
}

/** True when the page runs the Vite (ES-module) build of the Steam UI. */
export function isViteSteamUi(): boolean { return isViteRuntime(); }

/** test-only */
export function __resetViteIndexForTest(): void {
  index = { scanned: new Set(), routes: new Map(), protobufMsgChunks: [] };
  scanning = undefined;
}
