import {
  Capability,
  type SbApi,
} from '../api/api-types';

/**
 * Build a capability-gated view of the framework's SbApi for plugin use.
 *
 * Always-available modules (no gating): version, state, context, lifecycle,
 * scope, plugins, app.
 *
 * Capability-gated modules: ui, steam, configs, bus, pages, keys, net, trades —
 * present only if in the `granted` set.
 *
 * Note: types are widened with `as never` because TS makes optional
 * conditional-typing awkward; runtime, the gated modules are simply
 * absent (undefined) when not granted. Plugin author should check
 * `ctx.granted.has(Capability.X)` before using.
 */
export function buildGatedSb(real: SbApi, granted: ReadonlySet<Capability>): SbApi {
  // Freeze so plugins cannot replace or add API surface on their own ctx.sb.
  // Object.freeze with a getter is fine — the getter still runs; only the
  // mutable lifecycleState holder (inside index.ts closure) is not frozen.
  return Object.freeze({
    version: real.version,
    // Forward the live value so plugins observe loading → ready transitions
    // (a by-value snapshot would freeze whatever state existed at build time).
    get state() { return real.state; },
    context: real.context,
    app: real.app,
    lifecycle: real.lifecycle,
    scope: real.scope,
    plugins: real.plugins,
    ui:      granted.has(Capability.Ui)      ? real.ui      : (undefined as never),
    steam:   granted.has(Capability.Steam)   ? real.steam   : (undefined as never),
    configs: granted.has(Capability.Configs) ? real.configs : (undefined as never),
    bus:     granted.has(Capability.Bus)     ? real.bus     : (undefined as never),
    pages:   granted.has(Capability.Pages)   ? real.pages   : (undefined as never),
    keys:    granted.has(Capability.Keys)    ? real.keys    : (undefined as never),
    net:     granted.has(Capability.Net)     ? real.net     : (undefined as never),
    trades:  granted.has(Capability.Trades)  ? real.trades  : (undefined as never),
  });
}
