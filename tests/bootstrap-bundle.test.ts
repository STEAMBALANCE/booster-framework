import { beforeAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

let bundle: string;
beforeAll(async () => {
  const built = await Bun.build({
    entrypoints: [new URL('../src/index.ts', import.meta.url).pathname],
    target: 'browser', format: 'iife',
    define: { __SB_FRAMEWORK_VERSION__: JSON.stringify('test'), __SB_PRODUCTION__: 'true' },
  });
  if (!built.success) throw new AggregateError(built.logs, 'bootstrap build failed');
  bundle = await built.outputs[0]!.text();
});

test('the actual frozen bootstrap retains asynchronous plugin outcomes', async () => {
  const win = new Window({ url: 'https://steamloopback.host/index.html' });
  const globals = win as unknown as Record<string, unknown>;
  globals.BroadcastChannel = BroadcastChannel;
  globals.__SB_PLUGINS_MANIFEST__ = {
    injectorVersion: 'test', contextKind: 'main', userDisabledPlugins: [], plugins: [],
    _sec: { resolverName: 'testReply', steamIdentity: 'testIdentity' },
  };
  globals.__sb_native = (raw: string) => {
    const request = JSON.parse(raw);
    if (request.kind === 'notify') return;
    queueMicrotask(() => {
      const reply = globals.testReply as (id: number, response: unknown) => void;
      reply(request.requestId, { ok: true, result: { setupId: 'test-installation' } });
    });
  };
  try {
    win.eval(bundle);
    await new Promise(r => setTimeout(r, 30));
    const internal = globals.__sb_internal as { _pluginOutcomes?: unknown[] };
    expect(internal._pluginOutcomes).toEqual([]);
    expect(Object.isFrozen(globals.sb)).toBe(true);
    expect(Object.keys(globals.sb as object)).toEqual(['plugins']);
    expect(Object.getOwnPropertyDescriptor(win, 'testIdentity')).toMatchObject({
      enumerable: false, writable: false, configurable: true,
    });
    expect(typeof globals.testIdentity).toBe('function');
    expect((globals.__SB_PLUGINS_MANIFEST__ as Record<string, unknown>)._sec).toBeUndefined();
  } finally {
    (globals.__sb_internal as { rollbackAll?: () => void } | undefined)?.rollbackAll?.();
    await win.happyDOM.close();
  }
});
