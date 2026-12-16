import { describe, test, expect } from 'bun:test';
import { makeExternalTopup } from '../src/external-topup';

const REQ = 'booster-checkout.topup.external-open';
const RES = 'booster-checkout.topup.external-open-result';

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
  };
}
const apiWith = (bus: any) => ({ bus } as any);
// Checkout stand-in: answers every request with `reply`.
function answer(bus: ReturnType<typeof makeBus>, reply: Record<string, unknown>) {
  bus.subscribe(REQ, (d: any) => bus.publish(RES, { reqId: d.reqId, ...reply }));
}

describe('makeExternalTopup', () => {
  test('bad amount resolves bad-args without publishing', async () => {
    const bus = makeBus();
    const open = makeExternalTopup(apiWith(bus));
    for (const v of [0, -5, 0.5, NaN, Infinity, '500', {}]) {
      expect(await open(v)).toEqual({ ok: false, error: 'bad-args' });
    }
    expect(bus.published.length).toBe(0);
  });

  test('publishes reqId + amount, resolves ok', async () => {
    const bus = makeBus(); answer(bus, { ok: true });
    const open = makeExternalTopup(apiWith(bus));
    expect(await open(500)).toEqual({ ok: true });
    const p = bus.published.find((x) => x.topic === REQ)!;
    expect(typeof p.data.reqId).toBe('string');
    expect(p.data.amount).toBe(500);
  });

  test('no amount → request without amount field', async () => {
    const bus = makeBus(); answer(bus, { ok: true });
    const open = makeExternalTopup(apiWith(bus));
    expect(await open()).toEqual({ ok: true });
    expect(await open(null)).toEqual({ ok: true });
    for (const p of bus.published.filter((x) => x.topic === REQ)) {
      expect('amount' in p.data).toBe(false);
    }
  });

  test('ignores replies for other reqIds', async () => {
    const bus = makeBus();
    bus.subscribe(REQ, (d: any) => {
      bus.publish(RES, { reqId: 'other', ok: false, error: 'bad-args' });
      bus.publish(RES, { reqId: d.reqId, ok: true });
    });
    expect(await makeExternalTopup(apiWith(bus))(100)).toEqual({ ok: true });
  });

  test('unknown checkout error collapses to failed; bad-args passes through', async () => {
    const bus1 = makeBus(); answer(bus1, { ok: false, error: 'internal-x' });
    expect(await makeExternalTopup(apiWith(bus1))(100)).toEqual({ ok: false, error: 'failed' });
    const bus2 = makeBus(); answer(bus2, { ok: false, error: 'bad-args' });
    expect(await makeExternalTopup(apiWith(bus2))(100)).toEqual({ ok: false, error: 'bad-args' });
  });

  test('publish throw resolves failed (never rejects)', async () => {
    const api = { bus: { subscribe: () => () => {}, publish: () => { throw new Error('x'); } } } as any;
    expect(await makeExternalTopup(api)(100)).toEqual({ ok: false, error: 'failed' });
  });
});
