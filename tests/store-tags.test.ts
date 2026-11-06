import { test, expect, beforeEach, afterEach } from 'bun:test';
import {
  fetchTagNamesWithDeps, readClientLanguage, __resetTagNamesCacheForTest, TAG_NAMES_TIMEOUT_MS, type TagListDeps,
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

/** Resolves 'still pending' instead of hanging the run if `p` never settles. */
async function within<T>(p: Promise<T>, ms = 1000): Promise<T | 'still pending'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<'still pending'>((r) => { timer = setTimeout(() => r('still pending'), ms); });
  try { return await Promise.race([p, guard]); } finally { clearTimeout(timer); }
}

function gatedDeps() {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const calls: Array<{ language: string }> = [];
  const deps: TagListDeps = {
    resolveStub: () => ({
      GetTagList: async (_t, req) => {
        calls.push(req);
        await gate;
        return { GetEResult: () => 1, Body: () => ({ toObject: () => ({ tags: [{ tagid: 19, name: 'Action' }] }) }) };
      },
    }),
    getTransport: () => ({}),
  };
  return { deps, calls, release };
}

test('TAG_NAMES_TIMEOUT_MS is 5 s', () => {
  expect(TAG_NAMES_TIMEOUT_MS).toBe(5_000);
});

test('concurrent same-language calls share one GetTagList', async () => {
  const { deps, calls, release } = gatedDeps();
  const p1 = fetchTagNamesWithDeps('russian', deps);
  const p2 = fetchTagNamesWithDeps('russian', deps);
  release();
  const [m1, m2] = await Promise.all([within(p1), within(p2)]);
  expect(calls.length).toBe(1);
  expect(m1 instanceof Map && m1.get(19)).toBe('Action');
  expect(m2 instanceof Map && m2.get(19)).toBe('Action');
});

test('a hung GetTagList resolves an empty map at the timeout', async () => {
  const deps: TagListDeps = { resolveStub: () => ({ GetTagList: () => new Promise(() => {}) }), getTransport: () => ({}) };
  const r = await within(fetchTagNamesWithDeps('russian', deps, 20));
  expect(r instanceof Map && r.size).toBe(0);
});

test('a late GetTagList success still fills the cache', async () => {
  const { deps, calls, release } = gatedDeps();
  const first = await within(fetchTagNamesWithDeps('russian', deps, 20));
  expect(first instanceof Map && first.size).toBe(0);
  release();
  await new Promise((r) => setTimeout(r, 0));
  const second = await within(fetchTagNamesWithDeps('russian', deps, 20));
  expect(second instanceof Map && second.get(19)).toBe('Action');
  expect(calls.length).toBe(1);
});
