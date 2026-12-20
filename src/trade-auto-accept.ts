import type { SbApi } from './api/api-types';

const REQUEST_TOPIC = 'booster-checkout.trade-auto-accept.request';
const RESULT_TOPIC = 'booster-checkout.trade-auto-accept.result';
const TIMEOUT_MS = 10_000;

const fail = (code: 'bad-args' | 'timeout' | 'failed') =>
  new Error(`trade-auto-accept: ${code}`);

// Builds the delegate that the native host trade-auto-accept ops eval on Main:
// window[sec.tradeAutoAccept](req). Forwards {op:'get'} / {op:'set', enabled}
// to booster-checkout over sb.bus and resolves {enabled}. Unlike the topup
// delegate it REJECTS with Error('trade-auto-accept: <bad-args|timeout|failed>').
export function makeTradeAutoAccept(
  api: SbApi,
): (req: unknown) => Promise<{ enabled: boolean }> {
  let seq = 0;
  return (req) => new Promise<{ enabled: boolean }>((resolve, reject) => {
    const r = req as { op?: unknown; enabled?: unknown } | null;
    let payload: { op: 'get' } | { op: 'set'; enabled: boolean };
    if (r && typeof r === 'object' && r.op === 'get') {
      payload = { op: 'get' };
    } else if (r && typeof r === 'object' && r.op === 'set' && typeof r.enabled === 'boolean') {
      payload = { op: 'set', enabled: r.enabled };
    } else {
      reject(fail('bad-args'));
      return;
    }
    const reqId = `ta-${++seq}-${Date.now()}`;
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      fn();
    };
    const unsub = api.bus.subscribe(RESULT_TOPIC, (data) => {
      const d = data as { reqId?: unknown; ok?: unknown; enabled?: unknown; error?: unknown } | null;
      if (!d || d.reqId !== reqId) return;
      if (d.ok === true && typeof d.enabled === 'boolean') {
        const enabled = d.enabled;
        finish(() => resolve({ enabled }));
        return;
      }
      finish(() => reject(fail(d.ok === false && d.error === 'bad-args' ? 'bad-args' : 'failed')));
    });
    const timer = setTimeout(() => finish(() => reject(fail('timeout'))), TIMEOUT_MS);
    try {
      api.bus.publish(REQUEST_TOPIC, { reqId, ...payload });
    } catch {
      finish(() => reject(fail('failed')));
    }
  });
}
