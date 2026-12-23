import type { Bridge } from '../bridge';
import type { Registry } from '../registry';
import { nativeWarn } from '../native-warn';
import { createRelayChannel, type RelayChannel } from '../relay/channel';
import type { TradeAcceptResult, TradeExpected, TradeFindResult, TradesApi } from './api-types';

/** The native accept takes up to 5 s (cookies) + 8 s (GET) + 8 s (POST). Giving
 *  up earlier would lose the answer about a trade that did go through. */
const ACCEPT_TIMEOUT_MS = 25_000;

/** Public sb.trades factory. One bridge round-trip per accept; the native
 *  `trades_accept` op enforces Capability.Trades and the plugin allow-list
 *  by the envelope token, validates the offer against `expected`, and
 *  performs the accept with the Steam session (never exposed to JS). */
export function makeTradesApi(bridge: Bridge, registry?: Registry, relaySecret?: string): TradesApi {
  // Subscribers of the relay's `trade-offers-increased` event. The relay
  // channel is opened lazily on the first subscription (authenticated: untagged
  // inbound messages are dropped) and closed on registry rollback. Without a
  // registry (per-plugin token-bound instance) onIncomingOffer is a no-op;
  // bootstrap routes plugins to the framework-level instance instead.
  const listeners = new Set<() => void>();
  let ch: RelayChannel | null = null;
  let closed = false;

  registry?.push({
    description: 'trades-bc',
    undo: () => {
      closed = true;
      listeners.clear();
      try { ch?.close(); } catch { /* */ }
      ch = null;
    },
  });

  function ensureChannel(): void {
    if (ch || closed) return;
    ch = createRelayChannel(relaySecret);
    ch.onMessage((data) => {
      const msg = data as Record<string, unknown> | null;
      if (!msg || typeof msg !== 'object' || msg['kind'] !== 'trade-offers-increased') return;
      for (const cb of [...listeners]) {
        try { cb(); } catch (e) {
          // one subscriber must not block the next
          nativeWarn('trades.onIncomingOffer: subscriber threw', { error: String(e) });
        }
      }
    });
  }

  return {
    onIncomingOffer(cb: () => void): () => void {
      if (!registry || closed) return () => {};
      listeners.add(cb);
      ensureChannel();
      return () => { listeners.delete(cb); };
    },
    accept(tradeofferid: string, expected: TradeExpected): Promise<TradeAcceptResult> {
      return bridge.call<TradeAcceptResult>('trades_accept', { tradeofferid, expected }, { timeoutMs: ACCEPT_TIMEOUT_MS });
    },
    find(expected): Promise<TradeFindResult> {
      return bridge.call<TradeFindResult>('trades_find', { expected });
    },
    async notify(kind, item): Promise<void> {
      await bridge.call('trades_notify', { kind, item });
    },
  };
}
