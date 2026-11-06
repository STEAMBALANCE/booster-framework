import { describe, it, expect } from 'bun:test';
import { collectFriendsPayload, collectFriendPayload, dispatchFriendsCall } from '../src/friends/host';

function deps(over: { steam?: any; friends?: any } = {}): any {
  return {
    steam: {
      getCurrentUserAsync: async () => ({ accountName: 'login' }),
      getParentalState: async () => ({ locked: false }),
      getStoreCurrency: async () => 'RUB',
      ...over.steam,
    },
    friends: {
      getFriends: async () => ({ ready: true, connected: true, friends: [] }),
      getFriendData: async () => ({ ok: false, code: 'sb_not_a_friend' }),
      ...over.friends,
    },
  };
}

const okFriend = (data: any) => ({ ok: true, capturedAt: 1234, data });

describe('collectFriendsPayload', () => {
  it('list maps to snake_case', async () => {
    const d = deps({ friends: { getFriends: async () => ({ ready: true, connected: true, friends: [
      { steamId: '7656119800000001', accountId: 5, personaName: 'Alex', status: 'in_game', inGameAppId: 730, lastSeenOnline: 1793900000, avatarUrl: 'https://x/a.jpg' },
    ] }) } });
    const p = await collectFriendsPayload(d, 777);
    expect(p.captured_at).toBe(777);
    expect(p.ready).toBe(true);
    expect(p.friends[0]).toEqual({
      steam_id: '7656119800000001', account_id: 5, persona_name: 'Alex', nickname: null,
      avatar_url: 'https://x/a.jpg', status: 'in_game', in_game_appid: 730, last_seen_online: 1793900000,
    });
  });
  it('not ready + offline rejects sb_steam_offline', async () => {
    const d = deps({ friends: { getFriends: async () => ({ ready: false, connected: false, friends: [] }) } });
    await expect(collectFriendsPayload(d, 1)).rejects.toThrow(/^sb_steam_offline/);
  });
  it('not ready + connected is a successful ready:false', async () => {
    const d = deps({ friends: { getFriends: async () => ({ ready: false, connected: true, friends: [] }) } });
    const p = await collectFriendsPayload(d, 1);
    expect(p.ready).toBe(false);
    expect(p.friends).toEqual([]);
  });
  it('family view rejects sb_family_view_locked', async () => {
    const d = deps({ steam: { getParentalState: async () => ({ locked: true }) } });
    await expect(collectFriendsPayload(d, 1)).rejects.toThrow(/^sb_family_view_locked/);
  });
  it('no user rejects sb_user_unavailable', async () => {
    const d = deps({ steam: { getCurrentUserAsync: async () => { throw new Error('user-wait-timeout'); } } });
    await expect(collectFriendsPayload(d, 1)).rejects.toThrow(/^sb_user_unavailable/);
  });
});

describe('collectFriendPayload', () => {
  const lib = {
    visible: true, currency: 'KZT', tagNames: { '19': 'Action' },
    games: [
      { appid: 1, name: 'Free', playtimeForeverMinutes: 5, tags: [19], price: { isFree: true, finalMinor: 0 } },
      { appid: 2, name: 'Gone', playtimeForeverMinutes: 0, playtimeTwoWeeksMinutes: 3 },
    ],
  };
  it('friend maps library', async () => {
    const d = deps({ friends: { getFriendData: async () => okFriend({
      steamId: '7656119800000001', accountId: 5, personaName: 'Alex', avatarUrl: 'https://x/a.jpg',
      level: 12, createdAt: 1447027200, library: lib }) } });
    const p = await collectFriendPayload(d, '7656119800000001');
    expect(p.captured_at).toBe(1234);
    expect(p.steam_id).toBe('7656119800000001');
    expect(p.account_id).toBe(5);
    expect(p.level).toBe(12);
    expect(p.created_at).toBe(1447027200);
    expect(p.library.visible).toBe(true);
    expect(p.library.currency).toBe('KZT');
    expect(p.library.tag_names).toEqual({ '19': 'Action' });
    expect(p.library.games[0]).toEqual({
      appid: 1, name: 'Free', playtime_forever_minutes: 5, playtime_two_weeks_minutes: undefined,
      tags: [19], price: 0, original_price: null,
    });
    expect(p.library.games[1].price).toBeNull();
    expect(p.library.games[1].tags).toBeUndefined();
    expect(p.library.games[1].playtime_two_weeks_minutes).toBe(3);
  });
  it('missing level and createdAt become null', async () => {
    const d = deps({ friends: { getFriendData: async () => okFriend({
      steamId: '7656119800000001', accountId: 5, library: { visible: false, tagNames: {}, games: [] } }) } });
    const p = await collectFriendPayload(d, '7656119800000001');
    expect(p.level).toBeNull();
    expect(p.created_at).toBeNull();
    expect(p.persona_name).toBeNull();
    expect(p.avatar_url).toBeNull();
  });
  it('hidden library currency falls back to getStoreCurrency', async () => {
    const d = deps({ friends: { getFriendData: async () => okFriend({
      steamId: '7656119800000001', accountId: 5, library: { visible: false, tagNames: {}, games: [] } }) } });
    expect((await collectFriendPayload(d, 'x')).library.currency).toBe('RUB');
    const d2 = deps({ steam: { getStoreCurrency: async () => undefined }, friends: { getFriendData: async () => okFriend({
      steamId: '1', accountId: 5, library: { visible: false, tagNames: {}, games: [] } }) } });
    expect((await collectFriendPayload(d2, 'x')).library.currency).toBeNull();
  });
  it('outcome error rejects with its code prefix', async () => {
    const d = deps({ friends: { getFriendData: async () => ({ ok: false, code: 'sb_not_a_friend' }) } });
    await expect(collectFriendPayload(d, 'x')).rejects.toThrow(/^sb_not_a_friend/);
  });
  it('family view gates the friend call too', async () => {
    const d = deps({ steam: { getParentalState: async () => ({ locked: true }) } });
    await expect(collectFriendPayload(d, 'x')).rejects.toThrow(/^sb_family_view_locked/);
  });
});

describe('dispatchFriendsCall', () => {
  it('routes list and friend', async () => {
    const d = deps();
    expect((await dispatchFriendsCall(d, { op: 'list' }) as any).ready).toBe(true);
    await expect(dispatchFriendsCall(d, { op: 'friend', steamId: '1' })).rejects.toThrow(/^sb_not_a_friend/);
  });
  it('rejects unknown op', async () => {
    await expect(dispatchFriendsCall(deps(), { op: 'nope' })).rejects.toThrow(/^sb_invalid_request/);
    await expect(dispatchFriendsCall(deps(), null)).rejects.toThrow(/^sb_invalid_request/);
    await expect(dispatchFriendsCall(deps(), { op: 'friend' })).rejects.toThrow(/^sb_invalid_request/);
  });
});

describe('collectFriendPayload deadline', () => {
  it('passes the collection budget deadline to the friends client', async () => {
    let got: unknown;
    const d = deps({ friends: { getFriendData: async (_id: string, deadlineAt?: number) => {
      got = deadlineAt;
      return { ok: false, code: 'sb_not_a_friend' };
    } } });
    const before = Date.now();
    await expect(collectFriendPayload(d, 'x')).rejects.toThrow(/^sb_not_a_friend/);
    expect(typeof got).toBe('number');
    expect(got as number).toBeGreaterThanOrEqual(before + 35_000);
    expect(got as number).toBeLessThanOrEqual(Date.now() + 35_000);
  });
});
