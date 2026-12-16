import type { GetAvatarRequest, GetAvatarUrlRequest } from './protocol';
import type { RelayPoster } from './channel';
import { avatarUrlFromHash } from '../friends/store';

// Downscale target for the frontend-display avatar. A small JPEG data URI keeps
// the account-valuation payload light (~a few KB) vs the raw local PNG (tens of
// KB), while staying crisp enough for a header/profile thumbnail.
const AVATAR_MAX_PX = 128;
const AVATAR_MIME = 'image/jpeg';
const AVATAR_QUALITY = 0.85;

// Reads the current user's locally-cached avatar and returns a self-contained
// data URI the steambalance.cc frontend can render directly (the loopback
// avatarcache path isn't reachable from the content browser, so we pack the
// bytes here). The public CDN url is handleGetAvatarUrl below. This runs in SharedJSContext,
// same origin as steamloopback.host, so the canvas is NOT tainted and toDataURL
// works. Never throws across the relay; posts dataUrl:undefined on any failure.
export async function handleGetAvatar(msg: GetAvatarRequest, bc: RelayPoster): Promise<void> {
  let dataUrl: string | undefined;
  try { dataUrl = await encodeLocalAvatar(msg.steamId); } catch { dataUrl = undefined; }
  bc.postMessage({ kind: 'avatar-ok', requestId: msg.requestId, dataUrl });
}

const AVATAR_HASH_RE = /^[0-9a-f]{40}$/i;

// The current user's public avatar url on Steam's CDN, from the avatar hash
// the client's FriendStore keeps for the signed-in user (the same source the
// friends list maps). undefined while the store is not loaded yet, when it
// belongs to another account (account switch), or for a malformed hash.
// Synchronous and never throws across the relay.
export function handleGetAvatarUrl(msg: GetAvatarUrlRequest, bc: RelayPoster): void {
  let url: string | undefined;
  try { url = selfAvatarUrl(msg.steamId); } catch { url = undefined; }
  bc.postMessage({ kind: 'avatar-url-ok', requestId: msg.requestId, url });
}

function selfAvatarUrl(steamId: string): string | undefined {
  if (!/^[0-9]{1,20}$/.test(steamId)) return undefined;
  const self = (window as any).g_FriendsUIApp?.FriendStore?.self;
  if (!self || String(self.steamid64 ?? '') !== steamId) return undefined;
  const hash = self.persona?.m_strAvatarHash;
  if (typeof hash !== 'string' || !AVATAR_HASH_RE.test(hash)) return undefined;
  return avatarUrlFromHash(hash);
}

async function encodeLocalAvatar(steamId: string): Promise<string | undefined> {
  // steamId is our own resolved SteamID64; validate before interpolating it
  // into the fetch path (defense-in-depth against a malformed value).
  if (!/^[0-9]{1,20}$/.test(steamId)) return undefined;
  const resp = await fetch(`https://steamloopback.host/avatarcache/${steamId}.png`);
  if (!resp.ok) return undefined;
  const bmp = await createImageBitmap(await resp.blob());
  try {
    const scale = Math.min(1, AVATAR_MAX_PX / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(bmp, 0, 0, w, h);
    return canvas.toDataURL(AVATAR_MIME, AVATAR_QUALITY);
  } finally {
    bmp.close();
  }
}
