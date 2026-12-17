// Hand-written protobuf codec for Econ.GetInventoryItemsWithDescriptions#1.
//
// The Vite-built Steam client (1797451042+) keeps the Econ service namespace and
// its message classes module-private, so there is no stub to call. Steam's
// CProtoBufMsg + transport are still reachable, and they only need a body class
// that duck-types the generated ones:
//   request:  static fromObject(obj) → instance with serializeBinary(): Uint8Array
//   response: new Cls() + static deserializeBinaryFromReader(body, reader),
//             instance toObject() → the same snake_case shape Steam's toObject gives.
// Field numbers and wire types mirror Steam's own CEcon_* message descriptors
// (read from the live client, December 2026). Fields the booster does not use
// are skipped on decode.

export const ECON_INVENTORY_ROUTE = 'Econ.GetInventoryItemsWithDescriptions#1';

// ---------------------------------------------------------------- encoding

const WT_VARINT = 0, WT_FIXED64 = 1, WT_LEN = 2;

class Writer {
  private bytes: number[] = [];
  private tag(field: number, wt: number): void { this.varint(BigInt((field << 3) | wt)); }
  varint(v: bigint): void {
    let x = BigInt.asUintN(64, v);
    while (x >= 0x80n) { this.bytes.push(Number(x & 0x7fn) | 0x80); x >>= 7n; }
    this.bytes.push(Number(x));
  }
  uint(field: number, v: bigint | number | string | undefined): void {
    if (v === undefined || v === null || v === '') return;
    this.tag(field, WT_VARINT); this.varint(BigInt(v));
  }
  bool(field: number, v: boolean | undefined): void {
    if (v === undefined) return;
    this.tag(field, WT_VARINT); this.varint(v ? 1n : 0n);
  }
  fixed64(field: number, v: string | undefined): void {
    if (v === undefined || v === null || v === '') return;
    this.tag(field, WT_FIXED64);
    let x = BigInt.asUintN(64, BigInt(v));
    for (let i = 0; i < 8; i++) { this.bytes.push(Number(x & 0xffn)); x >>= 8n; }
  }
  string(field: number, v: string | undefined): void {
    if (v === undefined || v === null) return;
    const b = new TextEncoder().encode(v);
    this.tag(field, WT_LEN); this.varint(BigInt(b.length));
    for (const c of b) this.bytes.push(c);
  }
  result(): Uint8Array { return Uint8Array.from(this.bytes); }
}

export interface InventoryRequestObject {
  steamid?: string;
  appid: number;
  contextid: string;
  get_descriptions?: boolean;
  language?: string;
  start_assetid?: string;
  count?: number;
}

/** CEcon_GetInventoryItemsWithDescriptions_Request wire bytes. */
export function encodeInventoryRequest(r: InventoryRequestObject): Uint8Array {
  const w = new Writer();
  w.fixed64(1, r.steamid);
  w.uint(2, r.appid);
  w.uint(3, r.contextid);
  w.bool(4, r.get_descriptions);
  w.string(5, r.language);
  w.uint(8, r.start_assetid);
  w.uint(9, r.count);
  return w.result();
}

export class InventoryRequestBody {
  constructor(private readonly obj: InventoryRequestObject) {}
  static fromObject(obj: InventoryRequestObject): InventoryRequestBody { return new InventoryRequestBody(obj); }
  serializeBinary(): Uint8Array { return encodeInventoryRequest(this.obj); }
  toObject(): InventoryRequestObject { return this.obj; }
  getClassName(): string { return 'CEcon_GetInventoryItemsWithDescriptions_Request'; }
}

// ---------------------------------------------------------------- decoding

/** The public google-protobuf BinaryReader methods the decoder uses. */
export interface PbReader {
  nextField(): boolean;
  isEndGroup(): boolean;
  getFieldNumber(): number;
  getWireType(): number;
  skipField(): void;
  readUint64String(): string;
  readString(): string;
  readMessage(msg: unknown, fn: (msg: any, reader: PbReader) => void): void;
}

type Kind = 'num' | 'str64' | 'bool' | 'string';
type Schema = Record<number, [name: string, kind: Kind]>;

const ASSET: Schema = {
  1: ['appid', 'num'], 2: ['contextid', 'str64'], 3: ['assetid', 'str64'],
  4: ['classid', 'str64'], 5: ['instanceid', 'str64'], 7: ['amount', 'str64'],
};
const DESCRIPTION: Schema = {
  1: ['appid', 'num'], 2: ['classid', 'str64'], 3: ['instanceid', 'str64'],
  6: ['icon_url', 'string'], 9: ['tradable', 'bool'], 14: ['name', 'string'],
  16: ['type', 'string'], 17: ['market_name', 'string'], 18: ['market_hash_name', 'string'],
  25: ['marketable', 'bool'], 28: ['market_fee_app', 'num'],
};
const RESPONSE_SCALARS: Schema = {
  4: ['more_items', 'bool'], 5: ['last_assetid', 'str64'], 6: ['total_inventory_count', 'num'],
};

function readScalar(reader: PbReader, kind: Kind): unknown {
  const wt = reader.getWireType();
  if (kind === 'string') {
    if (wt !== WT_LEN) { reader.skipField(); return undefined; }
    return reader.readString();
  }
  if (wt !== WT_VARINT) { reader.skipField(); return undefined; }
  const s = reader.readUint64String();
  if (kind === 'bool') return s !== '0';
  if (kind === 'num') return Number(s);
  return s;
}

function readFlat(target: Record<string, unknown>, reader: PbReader, schema: Schema): void {
  while (reader.nextField()) {
    if (reader.isEndGroup()) break;
    const f = schema[reader.getFieldNumber()];
    if (!f) { reader.skipField(); continue; }
    const v = readScalar(reader, f[1]);
    if (v !== undefined) target[f[0]] = v;
  }
}

export interface InventoryResponseObject {
  assets: Record<string, unknown>[];
  descriptions: Record<string, unknown>[];
  more_items?: boolean;
  last_assetid?: string;
  total_inventory_count?: number;
}

export function decodeInventoryResponse(target: InventoryResponseObject, reader: PbReader): InventoryResponseObject {
  while (reader.nextField()) {
    if (reader.isEndGroup()) break;
    const field = reader.getFieldNumber();
    if ((field === 1 || field === 2) && reader.getWireType() === WT_LEN) {
      const item: Record<string, unknown> = {};
      reader.readMessage(item, (m, r) => readFlat(m, r, field === 1 ? ASSET : DESCRIPTION));
      (field === 1 ? target.assets : target.descriptions).push(item);
      continue;
    }
    const f = RESPONSE_SCALARS[field];
    if (!f) { reader.skipField(); continue; }
    const v = readScalar(reader, f[1]);
    if (v !== undefined) (target as unknown as Record<string, unknown>)[f[0]] = v;
  }
  return target;
}

export class InventoryResponseBody {
  private readonly data: InventoryResponseObject = { assets: [], descriptions: [] };
  static deserializeBinaryFromReader(body: InventoryResponseBody, reader: PbReader): InventoryResponseBody {
    decodeInventoryResponse(body.data, reader);
    return body;
  }
  toObject(): InventoryResponseObject { return this.data; }
  getClassName(): string { return 'CEcon_GetInventoryItemsWithDescriptions_Response'; }
}

/** A stand-in for Steam's module-private Econ stub, built on Steam's own
 *  CProtoBufMsg init helper and CM transport. */
export function makeSyntheticEconStub(initMsg: (cls: unknown, body: unknown) => unknown) {
  return {
    GetInventoryItemsWithDescriptions(transport: { SendMsg(route: string, msg: unknown, resp: unknown): Promise<any> }, req: InventoryRequestObject) {
      return transport.SendMsg(ECON_INVENTORY_ROUTE, initMsg(InventoryRequestBody, req), InventoryResponseBody);
    },
  };
}

