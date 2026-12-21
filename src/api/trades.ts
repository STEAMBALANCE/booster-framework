import type { Bridge } from '../bridge';
import type { TradeAcceptResult, TradeExpected, TradeFindResult, TradesApi } from './api-types';

/** Public sb.trades factory. One bridge round-trip per accept; the native
 *  `trades_accept` op enforces Capability.Trades and the plugin allow-list
 *  by the envelope token, validates the offer against `expected`, and
 *  performs the accept with the Steam session (never exposed to JS). */
export function makeTradesApi(bridge: Bridge): TradesApi {
  return {
    accept(tradeofferid: string, expected: TradeExpected): Promise<TradeAcceptResult> {
      return bridge.call<TradeAcceptResult>('trades_accept', { tradeofferid, expected });
    },
    find(expected): Promise<TradeFindResult> {
      return bridge.call<TradeFindResult>('trades_find', { expected });
    },
    async notify(kind, item): Promise<void> {
      await bridge.call('trades_notify', { kind, item });
    },
  };
}
