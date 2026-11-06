import { test, expect } from 'bun:test';
import { fetchPlayerLinksWithDeps } from '../src/steam-internals/player-link';

const ID = '76561198000000001';

function resp(eresult: number, accounts: unknown[]) {
  return { GetEResult: () => eresult, Body: () => ({ toObject: () => ({ accounts }) }) };
}

test('maps time_created and visibility; stub receives the steamids', async () => {
  let got: unknown;
  const map = await fetchPlayerLinksWithDeps([ID], {
    getTransport: () => ({}),
    resolveStub: () => ({
      GetPlayerLinkDetails: async (_t, req) => {
        got = req;
        return resp(1, [{ public_data: { steamid: ID, visibility_state: 3 }, private_data: { time_created: 1174717905 } }]);
      },
    }),
  });
  expect(got).toEqual({ steamids: [ID] });
  expect(map.get(ID)).toEqual({ createdAt: 1174717905, visibility: 3 });
});

test('private profile: createdAt undefined, visibility kept', async () => {
  const map = await fetchPlayerLinksWithDeps([ID], {
    getTransport: () => ({}),
    resolveStub: () => ({
      GetPlayerLinkDetails: async () => resp(1, [{ public_data: { steamid: ID, visibility_state: 1 }, private_data: {} }]),
    }),
  });
  expect(map.get(ID)).toEqual({ createdAt: undefined, visibility: 1 });
});

test('eresult other than 1 gives an empty map', async () => {
  const map = await fetchPlayerLinksWithDeps([ID], {
    getTransport: () => ({}),
    resolveStub: () => ({ GetPlayerLinkDetails: async () => resp(2, []) }),
  });
  expect(map.size).toBe(0);
});

test('stub throwing gives an empty map', async () => {
  const map = await fetchPlayerLinksWithDeps([ID], {
    getTransport: () => ({}),
    resolveStub: () => ({ GetPlayerLinkDetails: async () => { throw new Error('boom'); } }),
  });
  expect(map.size).toBe(0);
});

test('missing stub or transport gives an empty map', async () => {
  expect((await fetchPlayerLinksWithDeps([ID], { getTransport: () => ({}), resolveStub: () => undefined })).size).toBe(0);
  const stub = { GetPlayerLinkDetails: async () => resp(1, []) };
  expect((await fetchPlayerLinksWithDeps([ID], { getTransport: () => undefined, resolveStub: () => stub })).size).toBe(0);
});
