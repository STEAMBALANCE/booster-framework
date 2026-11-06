import type { GetOwnedGamesRequest } from './protocol';
import type { RelayPoster } from './channel';
import type { OwnedGame, OwnedGamesResult, GamePrice } from '../api/api-types';
import { readOwnedGames } from '../steam-internals/owned-games';
import { loadStoreData } from '../steam-internals/library-prices';
import { fetchTagNames } from '../steam-internals/store-tags';
import { deriveCurrency } from '../steam-internals/currency-map';

export interface OwnedGamesDeps { fetchTagNames(): Promise<Map<number, string>> }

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
      const store = await loadStoreData(games.map((g) => g.appid), { prices: !!msg.includePrices, tags: !!msg.includeTags });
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
        const names = await namesP;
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
