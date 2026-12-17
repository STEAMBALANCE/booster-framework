import { resolveServiceStub } from './service-stub';
import { getCmTransport, type CmResponse } from './cm-transport';

const PLAYER_ROUTE = 'Player.GetPlayerLinkDetails#1';

/** `createdAt` undefined = private profile **or** a Steam failure. */
export interface PlayerLink { readonly createdAt?: number; readonly visibility?: number }

type PlayerLinkStub = { GetPlayerLinkDetails(t: unknown, req: { steamids: string[] }): Promise<CmResponse> };

export interface PlayerLinkDeps {
  resolveStub(): PlayerLinkStub | undefined | Promise<PlayerLinkStub | undefined>;
  getTransport(): unknown | undefined;
}

/** Pure, dependency-injected core (unit-tested). Key = String(public_data.steamid).
 *  On any error returns an empty Map: `createdAt` undefined means a private
 *  profile **or** a Steam failure. Never throws. */
export async function fetchPlayerLinksWithDeps(
  steamIds: string[],
  deps: PlayerLinkDeps,
): Promise<Map<string, PlayerLink>> {
  const out = new Map<string, PlayerLink>();
  try {
    const stub = await deps.resolveStub();
    const transport = deps.getTransport();
    if (!stub || !transport) return out;
    const resp = await stub.GetPlayerLinkDetails(transport, { steamids: steamIds });
    if (resp?.GetEResult?.() !== 1) return out;
    const accounts = resp.Body().toObject()?.accounts;
    if (!Array.isArray(accounts)) return out;
    for (const a of accounts) {
      const id = a?.public_data?.steamid;
      if (id === undefined || id === null) continue;
      const created = a?.private_data?.time_created;
      const vis = a?.public_data?.visibility_state;
      out.set(String(id), {
        createdAt: typeof created === 'number' && created > 0 ? created : undefined,
        visibility: typeof vis === 'number' ? vis : undefined,
      });
    }
  } catch { return new Map(); }
  return out;
}

function resolveStub(): Promise<PlayerLinkStub | undefined> {
  return resolveServiceStub(PLAYER_ROUTE, 'GetPlayerLinkDetails');
}

/** Production entry. */
export function fetchPlayerLinks(steamIds: string[]): Promise<Map<string, PlayerLink>> {
  return fetchPlayerLinksWithDeps(steamIds, { resolveStub, getTransport: getCmTransport });
}
