import { test, expect, beforeEach, afterEach } from 'bun:test';
import {
  fetchTagNamesWithDeps, readClientLanguage, __resetTagNamesCacheForTest, type TagListDeps,
} from '../src/steam-internals/store-tags';

beforeEach(() => __resetTagNamesCacheForTest());

function makeDeps(eresult: number, tags: Array<{ tagid: number; name: string }> | undefined = [{ tagid: 19, name: 'Action' }]) {
  const calls: Array<{ language: string }> = [];
  const deps: TagListDeps = {
    resolveStub: () => ({
      GetTagList: async (_t, req) => {
        calls.push(req);
        return { GetEResult: () => eresult, Body: () => ({ toObject: () => ({ tags }) }) };
      },
    }),
    getTransport: () => ({}),
  };
  return { deps, calls };
}

test('maps GetTagList response to id->name', async () => {
  const { deps, calls } = makeDeps(1);
  const map = await fetchTagNamesWithDeps('russian', deps);
  expect(map.get(19)).toBe('Action');
  expect(calls).toEqual([{ language: 'russian' }]);
});

test('caches per language', async () => {
  const { deps, calls } = makeDeps(1);
  await fetchTagNamesWithDeps('russian', deps);
  await fetchTagNamesWithDeps('russian', deps);
  expect(calls.length).toBe(1);
  await fetchTagNamesWithDeps('english', deps);
  expect(calls.length).toBe(2);
});

test('does not cache a failed response', async () => {
  const { deps, calls } = makeDeps(2);
  expect((await fetchTagNamesWithDeps('russian', deps)).size).toBe(0);
  expect((await fetchTagNamesWithDeps('russian', deps)).size).toBe(0);
  expect(calls.length).toBe(2);
});

test('no stub -> empty map', async () => {
  const deps: TagListDeps = { resolveStub: () => undefined, getTransport: () => ({}) };
  expect((await fetchTagNamesWithDeps('russian', deps)).size).toBe(0);
});

test('no transport or throwing stub -> empty map', async () => {
  const { deps } = makeDeps(1);
  expect((await fetchTagNamesWithDeps('russian', { ...deps, getTransport: () => undefined })).size).toBe(0);
  const thrower: TagListDeps = {
    resolveStub: () => ({ GetTagList: async () => { throw new Error('x'); } }),
    getTransport: () => ({}),
  };
  expect((await fetchTagNamesWithDeps('russian', thrower)).size).toBe(0);
});

test('readClientLanguage reads LANGUAGE and falls back to english', () => {
  const g = globalThis as any;
  const orig = g.location;
  try {
    g.location = { search: '?foo=1&LANGUAGE=russian&x=2' };
    expect(readClientLanguage()).toBe('russian');
    g.location = { search: '?foo=1' };
    expect(readClientLanguage()).toBe('english');
    delete g.location;
    expect(readClientLanguage()).toBe('english');
  } finally { if (orig !== undefined) g.location = orig; }
});
