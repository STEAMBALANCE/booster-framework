import { resolveModuleByContent, pickExport } from './webpack-modules';
import { getCmTransport, type CmResponse } from './cm-transport';

const TAG_LIST_ROUTE = 'Store.GetTagList#1';

export interface TagListDeps {
  resolveStub(): { GetTagList(t: unknown, req: { language: string }): Promise<CmResponse> } | undefined;
  getTransport(): unknown | undefined;
}

const cache = new Map<string, Map<number, string>>();

/** Pure, dependency-injected core (unit-tested). Empty map on any failure; only successes are cached. */
export async function fetchTagNamesWithDeps(language: string, deps: TagListDeps): Promise<Map<number, string>> {
  const hit = cache.get(language);
  if (hit) return hit;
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
export function __resetTagNamesCacheForTest(): void { cache.clear(); }
