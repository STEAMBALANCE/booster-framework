import type { RelayPoster } from '../relay/channel';
import type { GetFriendDataRequest, GetFriendsRequest } from '../relay/protocol';
import { isCmConnected } from '../steam-internals/cm-transport';
import { fetchPlayerLinks } from '../steam-internals/player-link';
import { miniprofileLevel } from '../steam-internals/account-level';
import { loadStoreData } from '../steam-internals/library-prices';
import { fetchTagNames } from '../steam-internals/store-tags';
import { findFriend, isFriendsListReady, readFriendsList } from './store';
import { fetchFriendOwnedGames } from './library';
import { createFriendDataCollector } from './data';

export function handleGetFriends(msg: GetFriendsRequest, bc: RelayPoster): void {
  bc.postMessage({ kind: 'friends-ok', requestId: msg.requestId, result: readFriendsList() });
}

// One collector per relay: its queue, cache and in-flight map span all requests.
const collectFriendData = createFriendDataCollector({
  now: () => Date.now(),
  isCmConnected,
  isFriendsListReady,
  findFriend,
  fetchPlayerLinks,
  fetchLevel: miniprofileLevel,
  fetchOwnedGames: fetchFriendOwnedGames,
  loadStoreData,
  fetchTagNames: () => fetchTagNames(),
});

/** The collector never rejects, so a reply is always posted. */
export async function handleGetFriendData(msg: GetFriendDataRequest, bc: RelayPoster): Promise<void> {
  const deadlineAt = typeof msg.deadlineAt === 'number' ? msg.deadlineAt : undefined;
  const outcome = await collectFriendData(msg.steamId, deadlineAt);
  bc.postMessage({ kind: 'friend-data-ok', requestId: msg.requestId, outcome });
}
