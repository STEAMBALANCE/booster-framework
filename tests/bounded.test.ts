import { test, expect } from 'bun:test';
import { bounded, settleWithin } from '../src/bounded';

const never = <T>() => new Promise<T>(() => {});
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test('settleWithin resolves the value when the promise is fast', async () => {
  let timedOut = false;
  expect(await settleWithin(Promise.resolve(7), 50, 0, () => { timedOut = true; })).toBe(7);
  await sleep(80);
  expect(timedOut).toBe(false);
});

test('settleWithin resolves the fallback and reports a timeout when the promise hangs', async () => {
  let timedOut = 0;
  expect(await settleWithin(never<number>(), 10, -1, () => { timedOut++; })).toBe(-1);
  expect(timedOut).toBe(1);
});

test('settleWithin passes a rejection through', async () => {
  await expect(settleWithin(Promise.reject(new Error('boom')), 50, 0)).rejects.toThrow('boom');
});

test('settleWithin treats a negative budget as zero', async () => {
  expect(await settleWithin(never<number>(), -100, 3)).toBe(3);
  expect(await settleWithin(Promise.resolve(4), -100, 3)).toBe(4);
});

test('bounded never rejects: a rejection also resolves the fallback', async () => {
  expect(await bounded(Promise.reject(new Error('boom')), 50, 'fb')).toBe('fb');
  expect(await bounded(never<string>(), 10, 'fb')).toBe('fb');
  expect(await bounded(Promise.resolve('v'), 50, 'fb')).toBe('v');
});
