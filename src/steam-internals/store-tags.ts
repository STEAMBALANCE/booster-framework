import { resolveModuleByContent, pickExport } from './webpack-modules';
import { getCmTransport, type CmResponse } from './cm-transport';
import { bounded } from '../bounded';
import { nativeWarn } from '../native-warn';

const TAG_LIST_ROUTE = 'Store.GetTagList#1';

export interface TagListDeps {
  resolveStub(): { GetTagList(t: unknown, req: { language: string }): Promise<CmResponse> } | undefined;
  getTransport(): unknown | undefined;
}

/** Wait for GetTagList at most this long; the names are optional extras. */
export const TAG_NAMES_TIMEOUT_MS = 5_000;

const cache = new Map<string, Map<number, string>>();
/** One GetTagList per language at a time; concurrent callers share it. */
const inFlight = new Map<string, Promise<Map<number, string>>>();

/** Pure, dependency-injected core (unit-tested). Empty map on any failure or after
 *  `timeoutMs`; only successes are cached, and a success that lands after the
 *  timeout still fills the cache for the next call. Never rejects. */
export function fetchTagNamesWithDeps(
  language: string, deps: TagListDeps, timeoutMs: number = TAG_NAMES_TIMEOUT_MS,
): Promise<Map<number, string>> {
  const hit = cache.get(language);
  if (hit) return Promise.resolve(hit);
  let shared = inFlight.get(language);
  if (!shared) {
    const p: Promise<Map<number, string>> = loadTagNames(language, deps)
      .finally(() => { if (inFlight.get(language) === p) inFlight.delete(language); });
    inFlight.set(language, p);
    shared = p;
  }
  return bounded(shared, timeoutMs, new Map<number, string>(),
    () => nativeWarn('[sb] store-tags: GetTagList timed out'));
}

/** Never rejects. */
async function loadTagNames(language: string, deps: TagListDeps): Promise<Map<number, string>> {
  try {
    const stub = deps.resolveStub();
    const transport = deps.getTransport();
    if (!stub || !transport) return new Map();
    const resp = await stub.GetTagList(transport, { language });
    if (resp?.GetEResult?.() !== 1) return new Map();
    const tags = resp.Body().toObject()?.tags;
    if (!Array.isArray(tags) || tags.length === 0) return new Map();
    const map = new Map<number, string>();
    for (const t of tags) {
      if (typeof t?.tagid === 'number' && typeof t?.name === 'string') map.set(t.tagid, t.name);
    }
    if (map.size > 0) cache.set(language, map);
    return map;
  } catch { return new Map(); }
}

/** `LANGUAGE` from the SharedJSContext URL query, else 'english'. */
export function readClientLanguage(): string {
  try {
    if (typeof location !== 'undefined') {
      const lang = new URLSearchParams(location.search).get('LANGUAGE');
      if (lang) return lang;
    }
  } catch { /* fall through */ }
  return 'english';
}

function resolveStub(): ReturnType<TagListDeps['resolveStub']> {
  const mod = resolveModuleByContent(TAG_LIST_ROUTE);
  return pickExport(mod, (v) => !!v && typeof (v as any).GetTagList === 'function') as any;
}

/** Production entry. */
export function fetchTagNames(language: string = readClientLanguage()): Promise<Map<number, string>> {
  return fetchTagNamesWithDeps(language, { resolveStub, getTransport: getCmTransport });
}

/** test-only */
export function __resetTagNamesCacheForTest(): void { cache.clear(); inFlight.clear(); }
