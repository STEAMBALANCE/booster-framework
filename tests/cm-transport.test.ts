import { test, expect, afterEach } from 'bun:test';
import { getCmTransport, isCmConnected } from '../src/steam-internals/cm-transport';

const g = globalThis as any;
const origWindow = g.window;
afterEach(() => { if (origWindow === undefined) delete g.window; else g.window = origWindow; });

test('no window / no g_FriendsUIApp -> both undefined', () => {
  delete g.window;
  expect(getCmTransport()).toBeUndefined();
  expect(isCmConnected()).toBeUndefined();
  g.window = {};
  expect(getCmTransport()).toBeUndefined();
  expect(isCmConnected()).toBeUndefined();
});

test('returns the service transport', () => {
  const t = { id: 'transport' };
  g.window = { g_FriendsUIApp: { CMInterface: { GetServiceTransport: () => t } } };
  expect(getCmTransport()).toBe(t);
});

test('GetServiceTransport throwing -> undefined', () => {
  g.window = { g_FriendsUIApp: { CMInterface: { GetServiceTransport: () => { throw new Error('x'); } } } };
  expect(getCmTransport()).toBeUndefined();
});

test('isCmConnected reflects BConnectedToServer', () => {
  g.window = { g_FriendsUIApp: { CMInterface: { BConnectedToServer: () => false } } };
  expect(isCmConnected()).toBe(false);
  g.window = { g_FriendsUIApp: { CMInterface: { BConnectedToServer: () => true } } };
  expect(isCmConnected()).toBe(true);
});
