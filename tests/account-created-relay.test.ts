import { test, expect } from 'bun:test';
import { handleGetAccountCreated } from '../src/relay/account-created';

const ID = '76561198000000001';
function fakeBc() { const posted: any[] = []; return { posted, bc: { postMessage: (m: any) => posted.push(m) } as any }; }

test('posts createdAt from the player link', async () => {
  const { posted, bc } = fakeBc();
  await handleGetAccountCreated({ kind: 'get-account-created', requestId: 7, steamId: ID }, bc,
    { fetchPlayerLinks: async () => new Map([[ID, { createdAt: 1174717905, visibility: 3 }]]) });
  expect(posted).toEqual([{ kind: 'account-created-ok', requestId: 7, createdAt: 1174717905 }]);
});

test('empty map gives createdAt undefined', async () => {
  const { posted, bc } = fakeBc();
  await handleGetAccountCreated({ kind: 'get-account-created', requestId: 8, steamId: ID }, bc,
    { fetchPlayerLinks: async () => new Map() });
  expect(posted[0].createdAt).toBeUndefined();
  expect(posted[0].requestId).toBe(8);
});

test('invalid steamId does not call CM', async () => {
  const { posted, bc } = fakeBc();
  let called = false;
  await handleGetAccountCreated({ kind: 'get-account-created', requestId: 9, steamId: 'x' }, bc,
    { fetchPlayerLinks: async () => { called = true; return new Map(); } });
  expect(called).toBe(false);
  expect(posted).toEqual([{ kind: 'account-created-ok', requestId: 9, createdAt: undefined }]);
});

test('a throwing fetch still posts undefined', async () => {
  const { posted, bc } = fakeBc();
  await handleGetAccountCreated({ kind: 'get-account-created', requestId: 10, steamId: ID }, bc,
    { fetchPlayerLinks: async () => { throw new Error('x'); } });
  expect(posted[0].createdAt).toBeUndefined();
});
