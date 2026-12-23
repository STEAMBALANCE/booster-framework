import type { PluginManifest, PluginContext } from '../api/api-types';

// NB (B5 fix): renamed from internal `InitResult` (which collided with the
// PUBLIC `InitResult` exported by api-types.ts — that one describes plugin's
// init return type, void | cleanup-fn). This struct describes what the
// lifecycle orchestrator collects from each run.
export interface PluginInitOutcome {
  pluginId: string;
  ok: boolean;
  error?: string;
  cleanup?: () => void | Promise<void>;
}

const INIT_TIMEOUT_MS = 30_000;

/**
 * Run all plugins' init in registration order. Catches per-plugin errors;
 * other plugins continue. Returns array of PluginInitOutcome with cleanup-fns
 * for successful plugins.
 *
 * H2 fix: pending init promise gets a .catch() to suppress
 * unhandledRejection if it eventually throws after timeout. Cleanup-fn
 * returned post-timeout is dropped (plugin's DOM mutations are still
 * collected by framework registry and rolled back on rollbackAll).
 *
 * `results` is filled as plugins start, so a rollback can clean up the ones
 * already running. Once `signal` (the injection's scope) is aborted no further
 * plugin starts, and one that was starting is cleaned up when it is ready.
 */
export async function runPluginInits(
  plugins: readonly PluginManifest[],
  makeContext: (plugin: PluginManifest) => PluginContext,
  results: PluginInitOutcome[] = [],
  signal?: AbortSignal,
): Promise<PluginInitOutcome[]> {
  for (const plugin of plugins) {
    if (signal?.aborted) break;
    const ctx = makeContext(plugin);
    try {
      const initPromise = Promise.resolve(plugin.init(ctx));
      // Suppress unhandled-rejection if init rejects after timeout:
      initPromise.catch(() => { /* swallow late rejection */ });
      const initResult = await Promise.race([
        initPromise,
        new Promise<undefined>((resolve) =>
          setTimeout(() => resolve(undefined), INIT_TIMEOUT_MS),
        ),
      ]);
      const cleanup = (typeof initResult === 'function') ? initResult : undefined;
      results.push({ pluginId: plugin.id, ok: true, cleanup });
      if (signal?.aborted) runPluginCleanups(results);
    } catch (e) {
      results.push({ pluginId: plugin.id, ok: false, error: String(e) });
    }
  }
  return results;
}

/**
 * Run all cleanup-fns in REVERSE order (LIFO), each at most once. All of them
 * are called in this very task and not awaited: the next injection starts right
 * after the rollback, and a cleanup running later would remove its DOM.
 */
export function runPluginCleanups(results: readonly PluginInitOutcome[]): void {
  for (let i = results.length - 1; i >= 0; i--) {
    const { cleanup } = results[i];
    if (!cleanup) continue;
    results[i].cleanup = undefined;
    try {
      void Promise.resolve(cleanup()).catch(() => { /* swallow */ });
    } catch {
      // One bad cleanup must not block the others.
    }
  }
}
