import { ContextKind } from './api/api-types';

/**
 * Decide whether this injection is the SharedJSContext relay or a normal
 * (Main / Web / TabbedBrowser) framework instance.
 *
 * The injector's manifest prefix carries the authoritative contextKind — it
 * classified the CDP target before injection. Trust it when present: Steam
 * can create the SharedJSContext page slightly before
 * MainWindowBrowserManager is defined, and the old MWBM-presence probe then
 * misclassified the shared relay as a Main shell. Result: no relay, so every
 * attachPopup / cross-context bus call timed out for the whole session.
 *
 * Fall back to the MWBM probe only when there is no manifest prefix
 * (legacy injector / direct framework injection in tests).
 */
export function resolveSharedContext(
  manifestContextKind: string | undefined,
  hasMainWindowBrowserManager: boolean,
): boolean {
  if (manifestContextKind === ContextKind.Shared) return true;
  if (manifestContextKind !== undefined) return false;
  return hasMainWindowBrowserManager;
}
