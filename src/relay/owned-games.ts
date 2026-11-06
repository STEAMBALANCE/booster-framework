import type { GetOwnedGamesRequest } from './protocol';
import type { RelayPoster } from './channel';
import type { OwnedGame, OwnedGamesResult, GamePrice } from '../api/api-types';
import { readOwnedGames } from '../steam-internals/owned-games';
import { loadStoreData } from '../steam-internals/library-prices';
import { fetchTagNames } from '../steam-internals/store-tags';
import { deriveCurrency } from '../steam-internals/currency-map';
import { bounded } from '../bounded';

/** Store-stage bound: readOwnedGames (<= 3 s) + 14 s posts by ~17 s, inside the
 *  20 s Main wait, so a slow StoreItemCache degrades the games instead of
 *  turning the whole library into ready:false. */
export const OWNED_GAMES_STORE_TIMEOUT_MS = 14_000;

export interface OwnedGamesDeps {
  fetchTagNames(): Promise<Map<number, string>>;
  /** OWNED_GAMES_STORE_TIMEOUT_MS when absent (injectable for tests). */
  storeTimeoutMs?: number;
}

const defaultOwnedGamesDeps: OwnedGamesDeps = { fetchTagNames: () => fetchTagNames() };

export async function handleGetOwnedGames(
  msg: GetOwnedGamesRequest, bc: RelayPoster, deps: OwnedGamesDeps = defaultOwnedGamesDeps,
): Promise<void> {
  let result: OwnedGamesResult;
  try {
    // Tag names start alongside the library read and the store load (not after);
    // a failure only costs the names, never the games.
    const namesP: Promise<Map<number, string>> | undefined = msg.includeTags
      ? Promise.resolve().then(() => deps.fetchTagNames()).catch(() => new Map<number, string>())
      : undefined;
    const { games, ready, familySharedExcluded } = await readOwnedGames();
    if (!msg.includePrices && !msg.includeTags) {
      result = { games, pricesIncluded: false, ready, familySharedExcluded };
    } else {
      const storeTimeoutMs = deps.storeTimeoutMs ?? OWNED_GAMES_STORE_TIMEOUT_MS;
      const storeDeadline = Date.now() + storeTimeoutMs;
      const store = await loadStoreData(games.map((g) => g.appid), { prices: !!msg.includePrices, tags: !!msg.includeTags },
        { timeoutMs: storeTimeoutMs });
      let currency: string | undefined;
      const enriched: OwnedGame[] = games.map((g) => {
        const out: { -readonly [K in keyof OwnedGame]: OwnedGame[K] } = { ...g };
        if (msg.includePrices) {
          const price: GamePrice | undefined = store.prices.get(g.appid);
          if (!currency && price?.formattedFinal) currency = deriveCurrency(price.formattedFinal);
          out.price = price;
        }
        if (msg.includeTags) {
          const tags = store.tags.get(g.appid);
          if (tags) out.tags = tags;
        }
        return out;
      });
      result = { games: enriched, pricesIncluded: !!msg.includePrices, currency, ready, familySharedExcluded };
      if (namesP) {
        // Names share the store-stage deadline; past it they cost only tagNames.
        const names = await bounded(namesP, storeDeadline - Date.now(), new Map<number, string>());
        const tagNames: Record<string, string> = {};
        for (const g of enriched) {
          for (const id of g.tags ?? []) {
            const n = names.get(id);
            if (n !== undefined) tagNames[String(id)] = n;
          }
        }
        result = { ...result, tagNames };
      }
    }
  } catch {
    result = { games: [], pricesIncluded: !!msg.includePrices, ready: false, familySharedExcluded: 0 };
  }
  bc.postMessage({ kind: 'owned-games-ok', requestId: msg.requestId, result });
}
