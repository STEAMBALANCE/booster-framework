import type { GetAccountCreatedRequest } from './protocol';
import type { RelayPoster } from './channel';
import { fetchPlayerLinks } from '../steam-internals/player-link';

export interface AccountCreatedDeps { fetchPlayerLinks: typeof fetchPlayerLinks }

// Creation time of the current account (unix seconds) via CM
// Player.GetPlayerLinkDetails. Posts createdAt:undefined on any failure.
export async function handleGetAccountCreated(
  msg: GetAccountCreatedRequest,
  bc: RelayPoster,
  deps: AccountCreatedDeps = { fetchPlayerLinks },
): Promise<void> {
  let createdAt: number | undefined;
  try {
    // Same SteamID64 shape rule as the avatar handler.
    if (/^[0-9]{1,20}$/.test(msg.steamId)) {
      createdAt = (await deps.fetchPlayerLinks([msg.steamId])).get(msg.steamId)?.createdAt;
    }
  } catch { createdAt = undefined; }
  bc.postMessage({ kind: 'account-created-ok', requestId: msg.requestId, createdAt });
}
