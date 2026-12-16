import type { SbApi } from './api/api-types';

export interface ExternalTopupResult {
  ok: boolean;
  error?: string;
}

// Error codes that pass through from booster-checkout untouched; anything else
// collapses to 'failed' so internal codes never leak to steambalance.cc.
const PASSTHROUGH = new Set(['bad-args', 'timeout']);
const REQUEST_TOPIC = 'booster-checkout.topup.external-open';
const RESULT_TOPIC = 'booster-checkout.topup.external-open-result';
// Checkout replies synchronously on receipt (it buffers the open itself until
// its popup is ready), so a short timeout only fires when checkout is absent.
const TIMEOUT_MS = 10_000;

// Builds the delegate that the native host.openTopup op evals on Main:
// window[sec.topupOpen](amount). Never throws — every outcome is a resolved
// ExternalTopupResult. `amount` is optional: undefined/null opens the popup
// without a prefill; otherwise it must be a finite number ≥ 1.
export function makeExternalTopup(
  api: SbApi,
): (amount?: unknown) => Promise<ExternalTopupResult> {
  let seq = 0;
  return (amount) => new Promise<ExternalTopupResult>((resolve) => {
    const hasAmount = amount !== undefined && amount !== null;
    if (hasAmount && (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 1)) {
      resolve({ ok: false, error: 'bad-args' });
      return;
    }
    const reqId = `xt-${++seq}-${Date.now()}`;
    let done = false;
    const finish = (r: ExternalTopupResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      resolve(r);
    };
    const unsub = api.bus.subscribe(RESULT_TOPIC, (data) => {
      const d = data as { reqId?: unknown; ok?: unknown; error?: unknown } | null;
      if (!d || d.reqId !== reqId) return;
      if (d.ok === true) { finish({ ok: true }); return; }
      const raw = typeof d.error === 'string' ? d.error : 'failed';
      finish({ ok: false, error: PASSTHROUGH.has(raw) ? raw : 'failed' });
    });
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), TIMEOUT_MS);
    try {
      api.bus.publish(REQUEST_TOPIC, hasAmount ? { reqId, amount } : { reqId });
    } catch {
      finish({ ok: false, error: 'failed' });
    }
  });
}
