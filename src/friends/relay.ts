import type { RelayPoster } from '../relay/channel';
import type { GetFriendsRequest } from '../relay/protocol';
import { readFriendsList } from './store';

export function handleGetFriends(msg: GetFriendsRequest, bc: RelayPoster): void {
  bc.postMessage({ kind: 'friends-ok', requestId: msg.requestId, result: readFriendsList() });
}
