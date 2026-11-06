import { test, expect } from 'bun:test';
import { fetchFriendOwnedGamesWithDeps } from '../src/friends/library';

const ID = '76561198000000001';

function resp(eresult: number, body: unknown) {
  return { GetEResult: () => eresult, Body: () => ({ toObject: () => body }) };
}

test('sends steamid with appinfo and played free games', async () => {
  let got: unknown;
  let gotTransport: unknown;
  const transport = { t: 1 };
  await fetchFriendOwnedGamesWithDeps(ID, {
    getTransport: () => transport,
    resolveStub: () => ({
      GetOwnedGames: async (t, req) => { gotTransport = t; got = req; return resp(1, { games: [] }); },
    }),
  });
  expect(gotTransport).toBe(transport);
  expect(got).toEqual({ steamid: ID, include_appinfo: true, include_played_free_games: true });
});

test('maps playtime_forever and playtime_2weeks', async () => {
  const r = await fetchFriendOwnedGamesWithDeps(ID, {
    getTransport: () => ({}),
    resolveStub: () => ({
      GetOwnedGames: async () => resp(1, {
        games: [
          { appid: 730, name: 'Counter-Strike 2', playtime_forever: 1260, playtime_2weeks: 90, img_icon_url: 'x' },
          { appid: 220, name: 'Half-Life 2', playtime_forever: 0 },
        ],
      }),
    }),
  });
  expect(r.visible).toBe(true);
  expect(r.games).toEqual([
    { appid: 730, name: 'Counter-Strike 2', playtimeForeverMinutes: 1260, playtimeTwoWeeksMinutes: 90 },
    { appid: 220, name: 'Half-Life 2', playtimeForeverMinutes: 0 },
  ]);
  expect('playtimeTwoWeeksMinutes' in r.games[1]!).toBe(false);
});

test('visible library with no games body gives an empty list', async () => {
  const r = await fetchFriendOwnedGamesWithDeps(ID, {
    getTransport: () => ({}),
    resolveStub: () => ({ GetOwnedGames: async () => resp(1, {}) }),
  });
  expect(r).toEqual({ visible: true, games: [] });
});

test('eresult 15 means hidden game details', async () => {
  const r = await fetchFriendOwnedGamesWithDeps(ID, {
    getTransport: () => ({}),
    resolveStub: () => ({ GetOwnedGames: async () => resp(15, {}) }),
  });
  expect(r).toEqual({ visible: false, games: [] });
});

test('eresult 2 rejects with sb_steam_error', async () => {
  const p = fetchFriendOwnedGamesWithDeps(ID, {
    getTransport: () => ({}),
    resolveStub: () => ({ GetOwnedGames: async () => resp(2, {}) }),
  });
  await expect(p).rejects.toThrow(/^sb_steam_error: GetOwnedGames eresult 2$/);
});

test('stub throwing rejects with sb_steam_error', async () => {
  const p = fetchFriendOwnedGamesWithDeps(ID, {
    getTransport: () => ({}),
    resolveStub: () => ({ GetOwnedGames: async () => { throw new Error('boom'); } }),
  });
  await expect(p).rejects.toThrow(/^sb_steam_error/);
});

test('missing stub or transport rejects with sb_steam_error', async () => {
  await expect(fetchFriendOwnedGamesWithDeps(ID, { getTransport: () => ({}), resolveStub: () => undefined }))
    .rejects.toThrow(/^sb_steam_error/);
  const stub = { GetOwnedGames: async () => resp(1, { games: [] }) };
  await expect(fetchFriendOwnedGamesWithDeps(ID, { getTransport: () => undefined, resolveStub: () => stub }))
    .rejects.toThrow(/^sb_steam_error/);
});
