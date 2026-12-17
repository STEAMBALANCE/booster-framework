// A friend's owned games via CM Player.GetOwnedGames (relay-side, client session only).
import { resolveServiceStub } from '../steam-internals/service-stub';
import { getCmTransport, type CmResponse } from '../steam-internals/cm-transport';

// Same Player service module/export as GetGameBadgeLevels / GetPlayerLinkDetails.
const OWNED_GAMES_ROUTE = 'Player.GetOwnedGames#1';
/** EResult AccessDenied: the friend hid "Game details". */
const ERESULT_ACCESS_DENIED = 15;

export interface FriendOwnedGame {
  appid: number;
  name: string;
  playtimeForeverMinutes: number;
  playtimeTwoWeeksMinutes?: number;
}

type OwnedGamesStub = { GetOwnedGames(t: unknown, req: object): Promise<CmResponse> };

export interface FriendOwnedGamesDeps {
  resolveStub(): OwnedGamesStub | undefined | Promise<OwnedGamesStub | undefined>;
  getTransport(): unknown | undefined;
}

function mapGame(g: any): FriendOwnedGame[] {
  const appid = Number(g?.appid);
  if (!Number.isInteger(appid) || appid <= 0) return [];
  const out: FriendOwnedGame = {
    appid,
    name: typeof g.name === 'string' ? g.name : '',
    playtimeForeverMinutes: Number(g.playtime_forever) || 0,
  };
  const twoWeeks = Number(g.playtime_2weeks) || 0;
  if (twoWeeks > 0) out.playtimeTwoWeeksMinutes = twoWeeks;
  return [out];
}

/** Pure, dependency-injected core (unit-tested). eresult 15 = hidden game details
 *  (not an error); any other failure rejects with an `sb_steam_error:` message. */
export async function fetchFriendOwnedGamesWithDeps(
  steamId: string,
  deps: FriendOwnedGamesDeps,
): Promise<{ visible: boolean; games: FriendOwnedGame[] }> {
  const stub = await deps.resolveStub();
  const transport = deps.getTransport();
  if (!stub || !transport) throw new Error('sb_steam_error: GetOwnedGames unavailable');
  let eresult: number | undefined;
  let body: any;
  try {
    const resp = await stub.GetOwnedGames(transport, { steamid: steamId, include_appinfo: true, include_played_free_games: true });
    eresult = resp?.GetEResult?.();
    if (eresult === 1) body = resp.Body().toObject();
  } catch {
    throw new Error('sb_steam_error: GetOwnedGames failed');
  }
  if (eresult === ERESULT_ACCESS_DENIED) return { visible: false, games: [] };
  if (eresult !== 1) throw new Error(`sb_steam_error: GetOwnedGames eresult ${eresult}`);
  const raw = body?.games;
  return { visible: true, games: Array.isArray(raw) ? raw.flatMap(mapGame) : [] };
}

function resolveStub(): Promise<OwnedGamesStub | undefined> {
  return resolveServiceStub(OWNED_GAMES_ROUTE, 'GetOwnedGames');
}

/** Production entry. */
export function fetchFriendOwnedGames(steamId: string): Promise<{ visible: boolean; games: FriendOwnedGame[] }> {
  return fetchFriendOwnedGamesWithDeps(steamId, { resolveStub, getTransport: getCmTransport });
}
