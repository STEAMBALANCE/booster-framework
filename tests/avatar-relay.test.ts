import { describe, test, expect, afterEach } from 'bun:test';
import { handleGetAvatar, handleGetAvatarUrl } from '../src/relay/avatar';

function fakeBc() { const posted: any[] = []; return { posted, bc: { postMessage: (m: any) => posted.push(m) } as any }; }

const origFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = origFetch; });

test('rejects a malformed steamId without fetching → dataUrl undefined', async () => {
  let fetched = false;
  (globalThis as any).fetch = async () => { fetched = true; return { ok: true } as any; };
  const { posted, bc } = fakeBc();
  await handleGetAvatar({ kind: 'get-avatar', requestId: 7, steamId: '../../etc/passwd' }, bc);
  expect(fetched).toBe(false);
  expect(posted[0]).toEqual({ kind: 'avatar-ok', requestId: 7, dataUrl: undefined });
});

test('posts dataUrl undefined when the avatar file is missing (non-ok fetch)', async () => {
  (globalThis as any).fetch = async () => ({ ok: false, status: 404 } as any);
  const { posted, bc } = fakeBc();
  await handleGetAvatar({ kind: 'get-avatar', requestId: 9, steamId: '76561198094346560' }, bc);
  expect(posted[0]).toEqual({ kind: 'avatar-ok', requestId: 9, dataUrl: undefined });
});

test('swallows a fetch throw and still posts avatar-ok (never rejects across relay)', async () => {
  (globalThis as any).fetch = async () => { throw new Error('boom'); };
  const { posted, bc } = fakeBc();
  await handleGetAvatar({ kind: 'get-avatar', requestId: 11, steamId: '76561198094346560' }, bc);
  expect(posted[0]).toEqual({ kind: 'avatar-ok', requestId: 11, dataUrl: undefined });
});

describe('handleGetAvatarUrl', () => {
  const HASH = 'ef452059358a720c13bc2eb1b94abeac94dca477';
  const SID = '76561197988914697';
  const setSelf = (self: unknown): void => {
    (globalThis as any).window = { g_FriendsUIApp: { FriendStore: { self } } };
  };
  const origWindow = (globalThis as any).window;
  afterEach(() => { (globalThis as any).window = origWindow; });

  test('builds the public CDN url from the client\'s own avatar hash', () => {
    setSelf({ steamid64: SID, persona: { m_strAvatarHash: HASH } });
    const { posted, bc } = fakeBc();
    handleGetAvatarUrl({ kind: 'get-avatar-url', requestId: 3, steamId: SID }, bc);
    expect(posted[0]).toEqual({
      kind: 'avatar-url-ok', requestId: 3, url: `https://avatars.fastly.steamstatic.com/${HASH}_full.jpg`,
    });
  });

  test('an all-zero hash (no avatar set) maps to Steam\'s default avatar', () => {
    setSelf({ steamid64: SID, persona: { m_strAvatarHash: '0'.repeat(40) } });
    const { posted, bc } = fakeBc();
    handleGetAvatarUrl({ kind: 'get-avatar-url', requestId: 4, steamId: SID }, bc);
    expect(posted[0].url).toBe('https://avatars.fastly.steamstatic.com/fef49e7fa7e1997310d705b2a6158ff8dc1cdfeb_full.jpg');
  });

  test('another account\'s store (account switch), no store, or a malformed hash → url undefined', () => {
    const cases: unknown[] = [
      { steamid64: '76561198000000000', persona: { m_strAvatarHash: HASH } },
      { steamid64: SID, persona: { m_strAvatarHash: '../../x' } },
      { steamid64: SID, persona: {} },
      undefined,
    ];
    for (const self of cases) {
      setSelf(self);
      const { posted, bc } = fakeBc();
      handleGetAvatarUrl({ kind: 'get-avatar-url', requestId: 5, steamId: SID }, bc);
      expect(posted[0]).toEqual({ kind: 'avatar-url-ok', requestId: 5, url: undefined });
    }
  });

  test('a throwing store getter still answers (never rejects across the relay)', () => {
    (globalThis as any).window = { get g_FriendsUIApp() { throw new Error('boom'); } };
    const { posted, bc } = fakeBc();
    handleGetAvatarUrl({ kind: 'get-avatar-url', requestId: 6, steamId: SID }, bc);
    expect(posted[0]).toEqual({ kind: 'avatar-url-ok', requestId: 6, url: undefined });
  });
});
