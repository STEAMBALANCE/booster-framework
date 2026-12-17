import { test, expect } from 'bun:test';
import {
  encodeInventoryRequest, decodeInventoryResponse, InventoryRequestBody, InventoryResponseBody,
  makeSyntheticEconStub, ECON_INVENTORY_ROUTE, type PbReader, type InventoryResponseObject,
} from '../src/steam-internals/econ-inventory-codec';

// Minimal protobuf writer/reader for building and reading fixtures. The reader
// implements the public google-protobuf BinaryReader methods the codec uses.
function varint(v: bigint): number[] {
  const out: number[] = []; let x = BigInt.asUintN(64, v);
  while (x >= 0x80n) { out.push(Number(x & 0x7fn) | 0x80); x >>= 7n; }
  out.push(Number(x)); return out;
}
const tag = (f: number, wt: number) => varint(BigInt((f << 3) | wt));
const vField = (f: number, v: bigint | number) => [...tag(f, 0), ...varint(BigInt(v))];
const lenField = (f: number, b: number[]) => [...tag(f, 2), ...varint(BigInt(b.length)), ...b];
const sField = (f: number, s: string) => lenField(f, [...new TextEncoder().encode(s)]);
const f32Field = (f: number) => [...tag(f, 5), 1, 2, 3, 4];

class BytesReader implements PbReader {
  private pos: number; private field = 0; private wt = 0;
  constructor(private b: Uint8Array, start = 0, private end = b.length) { this.pos = start; }
  private rv(): bigint { let r = 0n, s = 0n; for (;;) { const c = this.b[this.pos++]!; r |= BigInt(c & 0x7f) << s; if (!(c & 0x80)) return r; s += 7n; } }
  nextField(): boolean { if (this.pos >= this.end) return false; const t = Number(this.rv()); this.field = t >>> 3; this.wt = t & 7; return true; }
  isEndGroup(): boolean { return this.wt === 4; }
  getFieldNumber(): number { return this.field; }
  getWireType(): number { return this.wt; }
  skipField(): void {
    if (this.wt === 0) this.rv(); else if (this.wt === 1) this.pos += 8; else if (this.wt === 5) this.pos += 4;
    else if (this.wt === 2) { const n = Number(this.rv()); this.pos += n; }
  }
  readUint64String(): string { return this.rv().toString(); }
  readString(): string { const n = Number(this.rv()); const s = new TextDecoder().decode(this.b.subarray(this.pos, this.pos + n)); this.pos += n; return s; }
  readMessage(msg: unknown, fn: (m: any, r: PbReader) => void): void {
    const n = Number(this.rv()); const sub = new BytesReader(this.b, this.pos, this.pos + n); fn(msg, sub); this.pos += n;
  }
}

test('request encodes Steam field numbers and wire types', () => {
  const bytes = encodeInventoryRequest({
    steamid: '76561198000000001', appid: 730, contextid: '2', get_descriptions: true,
    language: 'russian', count: 2000, start_assetid: '123456789012',
  });
  const r = new BytesReader(bytes); const seen: Record<number, [number, string]> = {};
  while (r.nextField()) {
    const f = r.getFieldNumber(), wt = r.getWireType();
    if (f === 1) { expect(wt).toBe(1); const v = new DataView(bytes.buffer).getBigUint64((r as any).pos, true); seen[1] = [wt, v.toString()]; r.skipField(); continue; }
    seen[f] = [wt, wt === 2 ? r.readString() : r.readUint64String()];
  }
  expect(seen).toEqual({
    1: [1, '76561198000000001'], 2: [0, '730'], 3: [0, '2'], 4: [0, '1'],
    5: [2, 'russian'], 8: [0, '123456789012'], 9: [0, '2000'],
  });
});

test('request omits absent optional fields', () => {
  const bytes = encodeInventoryRequest({ appid: 753, contextid: '6' });
  expect([...bytes]).toEqual([...vField(2, 753), ...vField(3, 6)]);
});

test('InventoryRequestBody duck-types a generated message class', () => {
  const body = InventoryRequestBody.fromObject({ appid: 440, contextid: '2' });
  expect(body.serializeBinary()).toBeInstanceOf(Uint8Array);
  expect(body.toObject()).toEqual({ appid: 440, contextid: '2' });
});

test('response decodes assets, descriptions and paging, skipping unknown fields', () => {
  const asset = [...vField(1, 730), ...vField(2, 2), ...vField(3, 40000000001n), ...vField(4, 310776), ...vField(5, 0), ...vField(7, 1), ...vField(9, 99)];
  const desc = [
    ...vField(1, 730), ...vField(2, 310776), ...vField(3, 0), ...sField(6, 'icon'), ...vField(9, 1),
    ...sField(14, 'AK-47 | Redline'), ...sField(16, 'Rifle'), ...sField(17, 'AK-47 | Redline (FT)'),
    ...sField(18, 'AK-47 | Redline (Field-Tested)'), ...vField(25, 1), ...vField(28, 730),
    ...lenField(26, sField(1, 'tag')), ...f32Field(40),
  ];
  const bytes = Uint8Array.from([
    ...lenField(1, asset), ...lenField(2, desc), ...lenField(3, asset),
    ...vField(4, 1), ...vField(5, 40000000001n), ...vField(6, 57), ...lenField(7, [1, 2]),
  ]);
  const out = decodeInventoryResponse({ assets: [], descriptions: [] }, new BytesReader(bytes));
  expect(out).toEqual({
    assets: [{ appid: 730, contextid: '2', assetid: '40000000001', classid: '310776', instanceid: '0', amount: '1' }],
    descriptions: [{
      appid: 730, classid: '310776', instanceid: '0', icon_url: 'icon', tradable: true,
      name: 'AK-47 | Redline', type: 'Rifle', market_name: 'AK-47 | Redline (FT)',
      market_hash_name: 'AK-47 | Redline (Field-Tested)', marketable: true, market_fee_app: 730,
    }],
    more_items: true, last_assetid: '40000000001', total_inventory_count: 57,
  } satisfies InventoryResponseObject);
});

test('a field with an unexpected wire type is skipped, not misread', () => {
  const bytes = Uint8Array.from([...sField(6, 'not-a-number'), ...vField(4, 0)]);
  const out = decodeInventoryResponse({ assets: [], descriptions: [] }, new BytesReader(bytes));
  expect(out).toEqual({ assets: [], descriptions: [], more_items: false });
});

test('InventoryResponseBody follows the generated-class deserialize contract', () => {
  const body = new InventoryResponseBody();
  const ret = InventoryResponseBody.deserializeBinaryFromReader(body, new BytesReader(Uint8Array.from(vField(6, 3))));
  expect(ret).toBe(body);
  expect(body.toObject().total_inventory_count).toBe(3);
});

test('synthetic stub sends the Econ route through Steam\'s init helper and transport', async () => {
  const calls: unknown[][] = [];
  const init = (cls: unknown, body: unknown) => ({ cls, body });
  const transport = { SendMsg: async (...a: unknown[]) => { calls.push(a); return 'resp'; } };
  const stub = makeSyntheticEconStub(init);
  const req = { appid: 730, contextid: '2' };
  expect(await stub.GetInventoryItemsWithDescriptions(transport, req)).toBe('resp');
  expect(calls).toEqual([[ECON_INVENTORY_ROUTE, { cls: InventoryRequestBody, body: req }, InventoryResponseBody]]);
});
