import { test, expect } from 'bun:test';
import { makeTradesApi } from '../src/api/trades';
import type { Bridge } from '../src/bridge';

function fakeBridge(reply: unknown, capture?: (op: string, args: any) => void): Bridge {
  return {
    call: async (op: string, args?: any) => { capture?.(op, args); return reply as any; },
    notify: () => {},
  };
}

test('accept sends trades_accept with exact args and returns the result as-is', async () => {
  let seenOp = ''; let seenArgs: any = null;
  const reply = { status: 'accepted', needs_confirmation: true };
  const trades = makeTradesApi(fakeBridge(reply, (op, args) => { seenOp = op; seenArgs = args; }));
  const r = await trades.accept('777', { appid: 730, market_hash_name: 'X', assetid: '1' });
  expect(seenOp).toBe('trades_accept');
  expect(seenArgs).toEqual({ tradeofferid: '777', expected: { appid: 730, market_hash_name: 'X', assetid: '1' } });
  expect(r).toBe(reply as any);
});

test('accept propagates bridge rejection', async () => {
  const b: Bridge = { call: async () => { throw new Error('trades_accept: denied'); }, notify: () => {} };
  await expect(makeTradesApi(b).accept('1', { appid: 1, market_hash_name: 'a', assetid: '' })).rejects.toThrow('denied');
});

test('notify sends trades_notify with exact args and resolves undefined', async () => {
  let seenOp = ''; let seenArgs: any = null;
  const trades = makeTradesApi(fakeBridge({ shown: true }, (op, args) => { seenOp = op; seenArgs = args; }));
  const r = await trades.notify('accepted', 'Tormented Staff');
  expect(seenOp).toBe('trades_notify');
  expect(seenArgs).toEqual({ kind: 'accepted', item: 'Tormented Staff' });
  expect(r).toBeUndefined();
});

test('notify propagates bridge rejection', async () => {
  const b: Bridge = { call: async () => { throw new Error('trades_notify: rate_limited'); }, notify: () => {} };
  await expect(makeTradesApi(b).notify('not_accepted', 'X')).rejects.toThrow('rate_limited');
});

test('find sends trades_find with exact expected and returns the bridge result as is', async () => {
  let seenOp = ''; let seenArgs: any = null;
  const result = { status: 'found', tradeofferid: '8123456789' };
  const trades = makeTradesApi(fakeBridge(result, (op, args) => { seenOp = op; seenArgs = args; }));
  const expected = { appid: 570, market_hash_name: 'Tormented Staff', assetid: '37503086969' };
  const r = await trades.find(expected);
  expect(seenOp).toBe('trades_find');
  expect(seenArgs).toEqual({ expected });
  expect(r).toBe(result);
});

test('find propagates bridge rejection', async () => {
  const b: Bridge = { call: async () => { throw new Error('trades_find: forbidden'); }, notify: () => {} };
  await expect(makeTradesApi(b).find({ appid: 570, market_hash_name: 'a', assetid: '1' })).rejects.toThrow('forbidden');
});
