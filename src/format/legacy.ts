import { caption, identifier, integer, MapFault, readEnvelope, strictUtf8, writeEnvelope, Writer } from './binary.js';

export const MAX_LEGACY_ORDERS = 2048;
export const MAX_MAP_ROWS = 4096;
export const MILEAGE_MAX = 25_000;

/**
 * 老工单：养护人员按“一条长步道编号 + 离起点里程”登记的施工空间范围。
 * start/until 是沿旧记录自带起量位置量出的米数（左闭右开），不是观测分钟。
 */
export type LegacyDirection = 'forward' | 'reverse';

export interface LegacyOrder {
  id: string;
  /** 老长步道编号（老图版 trails 中的 id）。 */
  trail: string;
  /** 起量位置：里程 0 所在的老图顶点 id，必须是老步道的一个端点。 */
  origin: string;
  /** 记录自带方向：里程增大方向相对老步道存储方向 from→to。 */
  direction: LegacyDirection;
  start: number;
  until: number;
  action: 'close' | 'narrow';
  width: number;
  note: string;
}

export interface LegacyWorks {
  edition: string;
  name: string;
  orders: LegacyOrder[];
}

export type FrozenLegacyWorks = LegacyWorks & { fingerprint: string };

/**
 * 图段对应资料的一行：把老里程区间 [oldStart,oldUntil) 投影到新版图段
 * newTrail 的弧长坐标（自该段 from 端点起算）。oldStart 对应 newStart，
 * oldUntil 对应 newUntil；direction 声明老里程增大方向与新段 from→to 的关系。
 */
export type MapOrientation = 'same' | 'reverse';

export interface MapRow {
  id: string;
  oldTrail: string;
  oldStart: number;
  oldUntil: number;
  newTrail: string;
  newStart: number;
  newUntil: number;
  direction: MapOrientation;
  note: string;
}

export interface Correspondence {
  edition: string;
  name: string;
  rows: MapRow[];
}

export type FrozenCorrespondence = Correspondence & { fingerprint: string };

function record(value: unknown, title: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MapFault('contract', `${title} must be an object`);
  }
  return value as Record<string, unknown>;
}

function optionalNote(value: unknown, title: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0) {
    return '';
  }
  return caption(value, title, max);
}

function optString(value: unknown, aliases: string[], fallback: string): string {
  for (const key of aliases) {
    const found = (value as Record<string, unknown>)[key];
    if (typeof found === 'string' && found.length) {
      return found;
    }
  }
  return fallback;
}

function optNumber(value: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const found = value[key];
    if (typeof found === 'number' && Number.isSafeInteger(found)) {
      return found;
    }
    if (typeof found === 'string' && /^-?\d+$/.test(found.trim())) {
      return Number(found.trim());
    }
  }
  return undefined;
}

function directionValue(value: unknown, reverseWords: string[], forwardWords: string[]): LegacyDirection | MapOrientation {
  if (typeof value === 'boolean') {
    return value ? 'reverse' : 'forward';
  }
  if (typeof value === 'number') {
    if (value === -1) {
      return 'reverse';
    }
    if (value === 1 || value === 0) {
      return 'forward';
    }
    throw new MapFault('contract', `unknown direction ${value}`);
  }
  const word = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (reverseWords.includes(word) || word === '-') {
    return 'reverse';
  }
  if (forwardWords.includes(word) || word === '+') {
    return 'forward';
  }
  throw new MapFault('contract', `unknown direction ${String(value)}`);
}

const FORWARD_WORDS = ['forward', 'along', 'same', 'up', 'increasing', 'fwd', 'asc', '正方向', '顺向'];
const REVERSE_WORDS = ['reverse', 'against', 'backward', 'back', 'down', 'rev', 'desc', '反方向', '颠倒'];

function legacyOrder(value: unknown): LegacyOrder {
  const v = record(value, 'legacy order');
  const id = identifier(optString(v, ['id', 'orderId', 'order'], ''), 'legacy order id');
  const trail = identifier(optString(v, ['trail', 'trailId', 'trailNumber', 'line', 'lineId', 'route'], ''),
    'legacy trail number');
  const originRaw = optString(v, [
    'origin', 'mileageOrigin', 'originVertex', 'originId', 'originNode', 'zero', 'zeroPoint',
    'zeroVertex', 'startPoint', 'startVertex', 'startId', 'fromVertex', 'startingPoint',
  ], '');
  const origin = originRaw ? identifier(originRaw, 'mileage origin') : '';
  const directionRaw = v.direction ?? v.dir ?? v.orientation ?? v.reversed;
  const direction = (directionRaw === undefined || directionRaw === null
    ? 'forward'
    : directionValue(directionRaw, REVERSE_WORDS, FORWARD_WORDS)) as LegacyDirection;
  const start = integer(optNumber(v, ['start', 'mileStart', 'mileageStart', 'startMileage', 'from', 'begin', 'lo']) ?? 0,
    'legacy mileage start', 0, MILEAGE_MAX);
  const until = integer(optNumber(v, ['until', 'mileUntil', 'mileageUntil', 'endMileage', 'to', 'end', 'hi']) ?? -1,
    'legacy mileage end', start + 1, MILEAGE_MAX);
  const rawAction = v.action;
  let action: 'close' | 'narrow';
  if (rawAction === 'close' || rawAction === 'narrow') {
    action = rawAction;
  } else {
    const guessedWidth = optNumber(v, ['width', 'clearWidth', 'netWidth']);
    action = guessedWidth !== undefined && guessedWidth > 0 ? 'narrow' : 'close';
  }
  const width = action === 'close'
    ? integer(optNumber(v, ['width']) ?? 0, 'closed width', 0, 0)
    : integer(optNumber(v, ['width', 'clearWidth', 'netWidth']) ?? 200, 'work width', 30, 1500);
  const note = optionalNote(v.note, 'legacy work note', 150);
  return { id, trail, origin, direction, start, until, action, width, note };
}

export function parseLegacyWorks(input: unknown): LegacyWorks {
  const fields = record(input, 'legacy works');
  if (!Array.isArray(fields.orders)) {
    throw new MapFault('contract', 'legacy orders must be a list');
  }
  integer(fields.orders.length, 'number of legacy orders', 0, MAX_LEGACY_ORDERS);
  const orders = fields.orders.map(legacyOrder);
  if (new Set(orders.map(row => row.id)).size !== orders.length) {
    throw new MapFault('conflict', 'a legacy order appears more than once');
  }
  orders.sort((a, b) => a.id.localeCompare(b.id));
  return {
    edition: identifier(fields.edition, 'chart edition'),
    name: identifier(fields.name, 'legacy works name'),
    orders,
  };
}

function putOptionalNote(w: Writer, note: string): void {
  const bytes = Buffer.from(note, 'utf8');
  if (Buffer.byteLength(note) > 150) {
    throw new MapFault('contract', 'legacy work note is too long');
  }
  w.u8(bytes.length);
  w.put(bytes);
}

function readOptionalNote(r: { u8(): number; slice(size: number): Buffer }): string {
  const size = r.u8();
  if (size > 150) {
    throw new MapFault('format', 'note size exceeds caption budget');
  }
  return strictUtf8(r.slice(size), 'correspondence note');
}

export function encodeLegacyWorks(input: unknown): Buffer {
  const parsed = parseLegacyWorks(input);
  const w = new Writer();
  w.id(parsed.edition, 'chart edition');
  w.id(parsed.name, 'legacy works name');
  w.u16(parsed.orders.length);
  for (const order of parsed.orders) {
    const row = new Writer();
    row.id(order.id, 'order');
    row.id(order.trail, 'trail');
    row.id(order.origin, 'origin');
    row.u8(Number(order.direction === 'reverse'));
    row.u32(order.start);
    row.u32(order.until);
    row.u8(Number(order.action === 'narrow'));
    row.u16(order.width);
    putOptionalNote(row, order.note);
    const segment = row.bytes();
    w.u16(segment.length);
    w.put(segment);
  }
  return writeEnvelope('LKLO', w.bytes());
}

export function decodeLegacyWorks(bytes: Buffer): FrozenLegacyWorks {
  const { body, fingerprint } = readEnvelope(bytes, 'LKLO');
  const edition = body.id('chart edition');
  const name = body.id('legacy works name');
  const count = integer(body.u16(), 'number of legacy orders', 0, MAX_LEGACY_ORDERS);
  const orders: LegacyOrder[] = [];
  for (let index = 0; index < count; index += 1) {
    const source = body.section(integer(body.u16(), 'legacy order section size', 19, 238));
    const id = source.id('order');
    const trail = source.id('trail');
    const origin = source.id('origin');
    const directionRaw = integer(source.u8(), 'legacy direction', 0, 1);
    const start = source.u32();
    const until = source.u32();
    const actionRaw = integer(source.u8(), 'legacy work kind', 0, 1);
    const width = source.u16();
    const note = readOptionalNote(source);
    source.end();
    orders.push(legacyOrder({
      id, trail, origin,
      direction: directionRaw ? 'reverse' : 'forward',
      start, until,
      action: actionRaw ? 'narrow' : 'close', width, note,
    }));
  }
  body.end();
  return { ...parseLegacyWorks({ edition, name, orders }), fingerprint };
}

function mapRow(value: unknown): MapRow {
  const v = record(value, 'correspondence row');
  const id = identifier(optString(v, ['id', 'rowId', 'mappingId'], ''), 'correspondence row id');
  const oldTrail = identifier(optString(v, ['oldTrail', 'legacyTrail', 'oldLine', 'oldRoute', 'trail'], ''),
    'old trail number');
  const newTrail = identifier(optString(v, ['newTrail', 'segment', 'newSegment', 'targetTrail', 'newLine'], ''),
    'new chart segment');
  const oldStart = integer(optNumber(v, ['oldStart', 'oldFrom', 'legacyStart', 'oldMileStart', 'start']) ?? 0,
    'old mileage start', 0, MILEAGE_MAX);
  const oldUntil = integer(optNumber(v, ['oldUntil', 'oldTo', 'legacyUntil', 'oldMileEnd', 'until']) ?? -1,
    'old mileage end', oldStart + 1, MILEAGE_MAX);
  const newStart = integer(optNumber(v, ['newStart', 'newFrom', 'arcStart', 'segmentStart', 'offset', 'newOffset']) ?? 0,
    'new arc start', 0, MILEAGE_MAX);
  const newUntil = integer(optNumber(v, ['newUntil', 'newTo', 'arcEnd', 'segmentEnd']) ?? -1,
    'new arc end', newStart < 0 ? 0 : newStart + 1, MILEAGE_MAX);
  const directionRaw = v.direction ?? v.orientation ?? v.dir ?? v.reversed;
  const direction = (directionRaw === undefined || directionRaw === null
    ? 'same'
    : directionValue(directionRaw, REVERSE_WORDS, FORWARD_WORDS)) as MapOrientation;
  const note = optionalNote(v.note, 'map row note', 150);
  return { id, oldTrail, oldStart, oldUntil, newTrail, newStart, newUntil, direction, note };
}

export function parseCorrespondence(input: unknown): Correspondence {
  const fields = record(input, 'correspondence document');
  const rawRows = fields.rows ?? fields.maps ?? fields.segments ?? fields.entries;
  if (!Array.isArray(rawRows)) {
    throw new MapFault('contract', 'correspondence rows must be a list');
  }
  integer(rawRows.length, 'number of correspondence rows', 0, MAX_MAP_ROWS);
  const rows = rawRows.map(mapRow);
  if (new Set(rows.map(row => row.id)).size !== rows.length) {
    throw new MapFault('conflict', 'a correspondence row appears more than once');
  }
  rows.sort((a, b) => a.id.localeCompare(b.id));
  return {
    edition: identifier(fields.edition, 'new chart edition'),
    name: identifier(fields.name, 'correspondence source name'),
    rows,
  };
}

export function encodeCorrespondence(input: unknown): Buffer {
  const parsed = parseCorrespondence(input);
  const w = new Writer();
  w.id(parsed.edition, 'new chart edition');
  w.id(parsed.name, 'correspondence source name');
  w.u16(parsed.rows.length);
  for (const row of parsed.rows) {
    const frame = new Writer();
    frame.id(row.id, 'row');
    frame.id(row.oldTrail, 'old trail');
    frame.id(row.newTrail, 'new segment');
    frame.u32(row.oldStart);
    frame.u32(row.oldUntil);
    frame.u32(row.newStart);
    frame.u32(row.newUntil);
    frame.u8(Number(row.direction === 'reverse'));
    putOptionalNote(frame, row.note);
    const segment = frame.bytes();
    w.u16(segment.length);
    w.put(segment);
  }
  return writeEnvelope('LKCM', w.bytes());
}

export function decodeCorrespondence(bytes: Buffer): FrozenCorrespondence {
  const { body, fingerprint } = readEnvelope(bytes, 'LKCM');
  const edition = body.id('new chart edition');
  const name = body.id('correspondence source name');
  const count = integer(body.u16(), 'number of correspondence rows', 0, MAX_MAP_ROWS);
  const rows: MapRow[] = [];
  for (let index = 0; index < count; index += 1) {
    const source = body.section(integer(body.u16(), 'correspondence row section size', 24, 243));
    const id = source.id('row');
    const oldTrail = source.id('old trail');
    const newTrail = source.id('new segment');
    const oldStart = source.u32();
    const oldUntil = source.u32();
    const newStart = source.u32();
    const newUntil = source.u32();
    const directionRaw = integer(source.u8(), 'map direction', 0, 1);
    const note = readOptionalNote(source);
    source.end();
    rows.push(mapRow({
      id, oldTrail, newTrail, oldStart, oldUntil, newStart, newUntil,
      direction: directionRaw ? 'reverse' : 'same', note,
    }));
  }
  body.end();
  return { ...parseCorrespondence({ edition, name, rows }), fingerprint };
}

export const LEGACY_MAGIC = 'LKLO';
export const MAP_MAGIC = 'LKCM';

/* 简短别名，便于按不同命名习惯导入。 */
export const encodeLegacy = encodeLegacyWorks;
export const decodeLegacy = decodeLegacyWorks;
export const encodeMap = encodeCorrespondence;
export const decodeMap = decodeCorrespondence;

export function magicOf(bytes: Buffer): string {
  return bytes.subarray(0, 4).toString('latin1');
}

/** 读取老工单档：优先识别有界二进制，否则按严格 UTF-8 JSON 解析。 */
export function loadLegacyWorks(bytes: Buffer): FrozenLegacyWorks {
  if (magicOf(bytes) === LEGACY_MAGIC) {
    return decodeLegacyWorks(bytes);
  }
  let text: string;
  try {
    text = strictUtf8(bytes, 'legacy works JSON');
  } catch (error) {
    throw error instanceof MapFault ? error : new MapFault('format', 'malformed UTF-8 in legacy works');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new MapFault('format', 'invalid legacy works JSON file');
  }
  return { ...parseLegacyWorks(parsed), fingerprint: '' };
}

/** 读取图段对应资料：二进制校验失败或 JSON 损坏都由调用方按证据状态收容。 */
export function loadCorrespondence(bytes: Buffer): FrozenCorrespondence {
  if (magicOf(bytes) === MAP_MAGIC) {
    return decodeCorrespondence(bytes);
  }
  let text: string;
  try {
    text = strictUtf8(bytes, 'correspondence JSON');
  } catch (error) {
    throw error instanceof MapFault ? error : new MapFault('format', 'malformed UTF-8 in correspondence');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new MapFault('format', 'invalid correspondence JSON file');
  }
  return { ...parseCorrespondence(parsed), fingerprint: '' };
}
