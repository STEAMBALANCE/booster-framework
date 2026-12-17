import { test, expect, beforeEach } from 'bun:test';
import { resolveViteServiceStub, resolveViteProtoBufMsgInit, __resetViteIndexForTest, type ViteDeps } from '../src/steam-internals/vite-modules';

const A = 'https://steamloopback.host/chunk~a.js?contenthash=1';
const B = 'https://steamloopback.host/chunk~b.js?contenthash=2';
const C = 'https://steamloopback.host/chunk~c.js?contenthash=3';

function makeDeps(sources: Record<string, string>, modules: Record<string, unknown>, loaded: string[]) {
  const fetched: string[] = []; const imported: string[] = [];
  const deps: ViteDeps & { fetched: string[]; imported: string[]; loaded: string[] } = {
    fetched, imported, loaded,
    loadedChunkUrls: () => [...deps.loaded],
    fetchText: async (u) => { fetched.push(u); return sources[u] ?? ''; },
    importModule: async (u) => { imported.push(u); return modules[u]; },
  };
  return deps;
}

beforeEach(() => __resetViteIndexForTest());

test('resolves a stub from the loaded chunk whose source sends the route', async () => {
  const stub = { GetOwnedGames() {} };
  const deps = makeDeps(
    { [A]: 'e.SendMsg(`Player.GetGameBadgeLevels#1`,i(x,t,n))', [B]: 'e.SendMsg(`Player.GetOwnedGames#1`,i(x,t,n))' },
    { [B]: { a: 1, k: stub } }, [A, B]);
  expect(await resolveViteServiceStub('Player.GetOwnedGames#1', 'GetOwnedGames', deps)).toBe(stub);
  expect(deps.imported).toEqual([B]);
});

test('scans each chunk once and reuses the index', async () => {
  const deps = makeDeps(
    { [A]: 'SendMsg(`Store.GetTagList#1`', [B]: 'SendMsg(`Player.GetOwnedGames#1`' },
    { [A]: { s: { GetTagList() {} } }, [B]: { s: { GetOwnedGames() {} } } }, [A, B]);
  await resolveViteServiceStub('Store.GetTagList#1', 'GetTagList', deps);
  await resolveViteServiceStub('Player.GetOwnedGames#1', 'GetOwnedGames', deps);
  expect(deps.fetched.sort()).toEqual([A, B]);
});

test('a miss re-scans only chunks loaded since the last scan', async () => {
  const deps = makeDeps({ [A]: '', [C]: 'SendMsg(`Store.GetTagList#1`' }, { [C]: { s: { GetTagList() {} } } }, [A]);
  expect(await resolveViteServiceStub('Store.GetTagList#1', 'GetTagList', deps)).toBeUndefined();
  deps.loaded.push(C);
  expect(await resolveViteServiceStub('Store.GetTagList#1', 'GetTagList', deps)).toBeTruthy();
  expect(deps.fetched).toEqual([A, C]);
});

test('undefined when the chunk keeps the service namespace private', async () => {
  const deps = makeDeps({ [A]: 'SendMsg(`Econ.GetInventoryItemsWithDescriptions#1`' }, { [A]: { x: 1 } }, [A]);
  expect(await resolveViteServiceStub('Econ.GetInventoryItemsWithDescriptions#1', 'GetInventoryItemsWithDescriptions', deps)).toBeUndefined();
});

test('never rejects when fetch or import fails', async () => {
  const deps = makeDeps({ [A]: 'SendMsg(`Player.GetOwnedGames#1`' }, {}, [A]);
  deps.importModule = async () => { throw new Error('boom'); };
  expect(await resolveViteServiceStub('Player.GetOwnedGames#1', 'GetOwnedGames', deps)).toBeUndefined();
  __resetViteIndexForTest();
  deps.fetchText = async () => { throw new Error('offline'); };
  expect(await resolveViteServiceStub('Player.GetOwnedGames#1', 'GetOwnedGames', deps)).toBeUndefined();
});

test('finds the CProtoBufMsg init helper by its shape', async () => {
  function initProtoBufMsgForServiceMethod(t: any, n: any, r: any) {
    const CProtoBufMsg: any = { InitFromObject: (a: any, b: any) => ({ a, b, Hdr: () => ({ set_debug_source() {} }) }) };
    const i = CProtoBufMsg.InitFromObject(t, n);
    if (r?.strDebugSource !== undefined) i.Hdr().set_debug_source(r.strDebugSource);
    return i;
  }
  const deps = makeDeps(
    { [A]: 'nothing', [B]: 'class t{static InitFromObject(n,r){}}' },
    { [B]: { other: () => 1, ar: initProtoBufMsgForServiceMethod } }, [A, B]);
  expect(await resolveViteProtoBufMsgInit(deps)).toBe(initProtoBufMsgForServiceMethod);
});
