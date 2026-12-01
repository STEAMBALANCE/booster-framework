import { test, expect } from 'bun:test';
import { ContextKind } from '../src/api/api-types';
import { resolveSharedContext } from '../src/context-mode';

test('manifest contextKind=shared wins even when MWBM is not defined yet', () => {
  // Regression: Steam can create the SharedJSContext page a beat before
  // MainWindowBrowserManager appears. The old MWBM-only probe then ran the
  // full Main framework inside the shared relay page (window.sb + no
  // __sb_relay_started), so attachPopup / bus calls timed out for the
  // session. The injector-classified contextKind must win.
  expect(resolveSharedContext(ContextKind.Shared, false)).toBe(true);
  expect(resolveSharedContext(ContextKind.Shared, true)).toBe(true);
});

test('non-shared manifest contextKinds stay on the Main path', () => {
  // A Main/Web/TabbedBrowser manifest is authoritative even if a future
  // Steam build exposes MWBM on that target too.
  expect(resolveSharedContext(ContextKind.Main, true)).toBe(false);
  expect(resolveSharedContext(ContextKind.Main, false)).toBe(false);
  expect(resolveSharedContext(ContextKind.Web, true)).toBe(false);
  expect(resolveSharedContext(ContextKind.TabbedBrowser, true)).toBe(false);
});

test('without a manifest prefix, fall back to the MWBM probe', () => {
  expect(resolveSharedContext(undefined, true)).toBe(true);
  expect(resolveSharedContext(undefined, false)).toBe(false);
});
