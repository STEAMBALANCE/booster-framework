import { describe, test, expect, jest } from 'bun:test';
import { makeTradeAutoAccept } from '../src/trade-auto-accept';

const REQ = 'booster-checkout.trade-auto-accept.request';
const RES = 'booster-checkout.trade-auto-accept.result';

function makeBus() {
  const subs = new Map<string, Set<(d: unknown) => void>>();
  const published: Array<{ topic: string; data: any }> = [];
  return {
    published,
    publish: (topic: string, data: unknown) => {
      published.push({ topic, data });
      subs.get(topic)?.forEach((cb) => cb(data));
    },
    subscribe: (topic: string, cb: (d: unknown) => void) => {
      let s = subs.get(topic); if (!s) { s = new Set(); subs.set(topic, s); }
      s.add(cb); return () => { s!.delete(cb); };
    },
    count: (topic: string) => subs.get(topic)?.size ?? 0,
  };
}
const apiWith = (bus: any) => ({ bus } as any);
function answer(bus: ReturnType<typeof makeBus>, reply: Record<string, unknown>) {
  bus.subscribe(REQ, (d: any) => bus.publish(RES, { reqId: d.reqId, ...reply }));
}
const rejMsg = async (p: Promise<unknown>) => {
  try { await p; } catch (e) { return (e as Error).message; }
  return 'resolved';
};

describe('makeTradeAutoAccept', () => {
  test('get publishes {reqId, op:get} and resolves enabled', async () => {
    const bus = makeBus(); answer(bus, { ok: true, enabled: true });
    const fn = makeTradeAutoAccept(apiWith(bus));
    expect(await fn({ op: 'get' })).toEqual({ enabled: true });
    const p = bus.published.find((x) => x.topic === REQ)!;
    expect(typeof p.data.reqId).toBe('string');
    expect(p.data.op).toBe('get');
    expect('enabled' in p.data).toBe(false);
    expect(bus.count(RES)).toBe(0);
  });

  test('set publishes enabled and resolves new value', async () => {
    const bus = makeBus(); answer(bus, { ok: true, enabled: false });
    const fn = makeTradeAutoAccept(apiWith(bus));
    expect(await fn({ op: 'set', enabled: false })).toEqual({ enabled: false });
    const p = bus.published.find((x) => x.topic === REQ)!;
    expect(p.data.op).toBe('set');
    expect(p.data.enabled).toBe(false);
  });

  test('ignores replies for other reqIds', async () => {
    const bus = makeBus();
    bus.subscribe(REQ, (d: any) => {
      bus.publish(RES, { reqId: 'other', ok: false, error: 'bad-args' });
      bus.publish(RES, { reqId: d.reqId, ok: true, enabled: true });
    });
    expect(await makeTradeAutoAccept(apiWith(bus))({ op: 'get' })).toEqual({ enabled: true });
  });

  test('bad req rejects bad-args without publishing', async () => {
    const bus = makeBus();
    const fn = makeTradeAutoAccept(apiWith(bus));
    for (const v of [undefined, null, 'get', {}, { op: 'x' }, { op: 'set' }, { op: 'set', enabled: 'x' }, { op: 'set', enabled: 1 }]) {
      expect(await rejMsg(fn(v))).toBe('trade-auto-accept: bad-args');
    }
    expect(bus.published.length).toBe(0);
  });

  test('ok reply with non-boolean enabled rejects failed', async () => {
    const bus = makeBus(); answer(bus, { ok: true, enabled: 'yes' });
    expect(await rejMsg(makeTradeAutoAccept(apiWith(bus))({ op: 'get' }))).toBe('trade-auto-accept: failed');
  });

  test('ok:false: bad-args passes through, others become failed', async () => {
    const b1 = makeBus(); answer(b1, { ok: false, error: 'bad-args' });
    expect(await rejMsg(makeTradeAutoAccept(apiWith(b1))({ op: 'get' }))).toBe('trade-auto-accept: bad-args');
    const b2 = makeBus(); answer(b2, { ok: false, error: 'internal-x' });
    expect(await rejMsg(makeTradeAutoAccept(apiWith(b2))({ op: 'get' }))).toBe('trade-auto-accept: failed');
  });

  test('timeout rejects after 10 s and unsubscribes', async () => {
    jest.useFakeTimers();
    try {
      const bus = makeBus();
      const p = rejMsg(makeTradeAutoAccept(apiWith(bus))({ op: 'get' }));
      jest.advanceTimersByTime(10_000);
      expect(await p).toBe('trade-auto-accept: timeout');
      expect(bus.count(RES)).toBe(0);
    } finally { jest.useRealTimers(); }
  });

  test('publish throw rejects failed', async () => {
    const api = { bus: { subscribe: () => () => {}, publish: () => { throw new Error('x'); } } } as any;
    expect(await rejMsg(makeTradeAutoAccept(api)({ op: 'get' }))).toBe('trade-auto-accept: failed');
  });
});
