// One entry point for "give me Steam's ServiceMethod stub that owns `method`".
// Webpack-built clients (before Steam 1797451042) resolve synchronously through
// webpackChunksteamui; the Vite-built client resolves through its loaded ES-module
// chunks. Callers never need to know which build is running.

import { resolveModuleByContent, pickExport } from './webpack-modules';
import { resolveViteServiceStub } from './vite-modules';

/** undefined when neither build exposes the stub. Never rejects. */
export async function resolveServiceStub(route: string, method: string): Promise<any | undefined> {
  try {
    const legacy = pickExport(resolveModuleByContent(route), (v) => !!v && typeof (v as any)[method] === 'function');
    if (legacy) return legacy;
  } catch { /* fall through to Vite */ }
  return resolveViteServiceStub(route, method);
}
