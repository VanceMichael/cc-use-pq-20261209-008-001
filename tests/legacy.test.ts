import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { hash, MapFault } from '../src/format/binary.js';
import {
  decodeCorrespondence, decodeLegacyWorks, encodeCorrespondence, encodeLegacyWorks,
  parseCorrespondence, parseLegacyWorks, type Correspondence, type LegacyWorks,
} from '../src/format/legacy.js';
import { analyzeLegacy, buildInspectionSheet, locateOldMileage, type EvidenceInput } from '../src/desk/legacy.js';
import { markWalk, validateSlip } from '../src/desk/evidence.js';
import { assemble } from '../src/desk/review.js';
import { chartFile as bayChartFile, workFile as bayWorkFile, profile as bayProfile, chart as bayChart, works as bayWorks } from '../examples/fixtures.js';
import {
  legacyProfile, legacyOldChart, legacyNewChart, legacyOrders, mapCorrect, mapShifted,
  mapPartial, mapReversed, tailOrders, oldChartFile, newChartFile, legacyFile,
  mapCorrectFile, mapShiftedFile, mapPartialFile, mapReversedFile,
} from '../examples/legacy.js';

const input = (maps: EvidenceInput[], legacy: LegacyWorks = legacyOrders) => ({
  oldChart: legacyOldChart,
  newChart: legacyNewChart,
  profile: legacyProfile,
  minute: 100,
  legacy,
  maps,
});

function corruptByte(bytes: Buffer, offset = 40): Buffer {
  const broken = Buffer.from(bytes);
  broken[offset] ^= 0xff;
  return broken;
}

test('legacy mileage and correspondence documents round-trip through bounded envelopes', () => {
  const legacyBytes = encodeLegacyWorks(legacyOrders);
  const decoded = decodeLegacyWorks(legacyBytes);
  assert.equal(decoded.fingerprint, legacyBytes.subarray(-32).toString('hex'));
  const { fingerprint, ...rest } = decoded;
  assert.deepEqual(rest, parseLegacyWorks(legacyOrders));
  assert.equal(decoded.orders[0]?.start, 360);
  assert.equal(decoded.orders[0]?.until, 640);
  assert.equal(decoded.orders[0]?.direction, 'forward');

  const mapBytes = encodeCorrespondence(mapCorrect);
  const decodedMap = decodeCorrespondence(mapBytes);
  assert.deepEqual(decodedMap.rows, parseCorrespondence(mapCorrect).rows);
  assert.equal(decodedMap.rows.length, 2);
  assert.throws(() => decodeLegacyWorks(mapBytes), /file identifier/);
  assert.throws(() => decodeCorrespondence(legacyBytes), /file identifier/);

  // 任意截断前缀都必须在解析层被拒绝，而不是产出半套对应关系。
  for (const bytes of [legacyBytes, mapBytes]) {
    for (let length = 0; length < bytes.length; length += 37) {
      assert.throws(() => (bytes === legacyBytes ? decodeLegacyWorks(bytes.subarray(0, length))
        : decodeCorrespondence(bytes.subarray(0, length))), e => e instanceof MapFault);
    }
  }
  // 翻转字节且不重算摘要：校验失败归类为格式损坏。
  assert.throws(() => decodeCorrespondence(corruptByte(mapCorrectFile())), /checksum|file identifier|declared length|UTF-8|section/);
});

test('crossing old order maps to the exact small new segments and keeps junction and bypass open', () => {
  const result = analyzeLegacy(input([mapCorrect, mapShifted]));
  const report = result.report;
  assert.equal(report.summary.orders, 1);
  assert.equal(report.summary.exactOrders, 1);
  assert.equal(report.summary.mappedPieces, 2);
  assert.equal(report.summary.coveredMetres, 280);
  const order = report.orders[0]!;
  assert.equal(order.status, 'exact');
  assert.deepEqual(order.pieces.map(p => [p.old.start, p.old.until, p.new.trail, p.new.from, p.new.to]), [
    [360, 500, 'rs-west', 360, 500],
    [500, 640, 'rs-east', 0, 140],
  ]);
  assert.ok(order.pieces.every(p => p.basis === 'chart-chain'));
  // 矛盾来件的两种说法都被留证：越界行无效，错位行与图版链不符。
  assert.deepEqual(order.disputes.map(c => c.row).sort(), ['cb-1', 'cb-2']);
  const cb2 = order.disputes.find(c => c.row === 'cb-2')!;
  assert.equal(cb2.valid, true);
  assert.equal(cb2.matchesChain, false);
  assert.ok(order.claims.some(c => c.row === 'ca-2' && c.matchesChain === true));

  const fork = report.junction.find(j => j.id === 'fork')!;
  const access = Object.fromEntries(fork.sides.map(s => [s.side, s]));
  assert.equal(access['north-gate']!.reachable, true);
  assert.equal(access['north-gate']!.distance, 300);
  assert.equal(access['west-gate']!.reachable, false);
  assert.equal(access['east-gate']!.reachable, false);
  assert.deepEqual(access['west-gate']!.blocked.map(b => [b.parent, b.arcFrom, b.arcTo, b.orders]),
    [['rs-west', 360, 500, ['wo-cross-01']]]);
  assert.deepEqual(access['east-gate']!.blocked.map(b => [b.parent, b.arcFrom, b.arcTo, b.orders]),
    [['rs-east', 0, 140, ['wo-cross-01']]]);
});

test('the inspection sheet joins original mileage with the current route and chain coordinates', () => {
  const result = analyzeLegacy(input([mapCorrect, mapShifted]));
  const reachable = buildInspectionSheet(result, 'north-gate', 'fork');
  assert.equal(reachable.connected, true);
  assert.equal(reachable.route?.distance, 300);
  // 旁路是新接入的开放旁路，不属于老长步道，因此没有原里程坐标。
  assert.deepEqual(reachable.segments.map(s => [s.trail, s.arcFrom, s.arcTo, s.oldMileage]), [
    ['bypass', 0, 300, undefined],
  ]);
  // 旁路不属于老长步道，其旧里程由链上兜底为工单坐标是不可能的；这里验证 chainLine 双坐标。
  assert.deepEqual(reachable.chainLine.map(l => [l.trail, l.oldMileage.from, l.oldMileage.to,
    l.restrictedPieces.map(p => [p.arc.from, p.arc.to])]), [
    ['rs-west', 0, 500, [[360, 500]]],
    ['rs-east', 500, 1000, [[0, 140]]],
  ]);

  const cut = buildInspectionSheet(result, 'west-gate', 'east-gate');
  assert.equal(cut.connected, false);
  assert.equal(cut.route, null);
  assert.deepEqual(cut.mileage.map(m => [m.old.start, m.old.until, m.new.trail, m.new.from, m.new.to]), [
    [360, 500, 'rs-west', 360, 500],
    [500, 640, 'rs-east', 0, 140],
  ]);
  const locate = locateOldMileage(result.report, 'wo-cross-01', 600);
  assert.equal(locate.location?.trail, 'rs-east');
  assert.equal(locate.location?.from, 100);
  assert.equal(locateOldMileage(result.report, 'wo-cross-01', 450).location?.from, 450);
});

test('missing correspondence marks exactly the uncovered mileage as undetermined', () => {
  const result = analyzeLegacy(input([mapPartial], tailOrders));
  const tail = result.report.orders[0]!;
  assert.equal(tail.id, 'wo-tail-02');
  assert.equal(tail.status, 'unresolved');
  assert.deepEqual(tail.pieces, []);
  assert.equal(tail.unresolved.length, 1);
  assert.equal(tail.unresolved[0]!.reason, 'missing');
  assert.deepEqual(tail.unresolved[0]!.old, { start: 800, until: 900 });
  assert.equal(result.report.summary.missingCells, 1);
});

test('contradictory materials without a chart chain stay conflicted instead of guessing', () => {
  const oldChart = {
    edition: 'conflict-old',
    vertices: [
      { id: 'oa', label: '老甲', x: 0, y: 0, kind: 'gate' as const },
      { id: 'ob', label: '老乙', x: 1000, y: 0, kind: 'gate' as const },
    ],
    trails: [{ id: 'long', from: 'oa', to: 'ob', distance: 1000, width: 225, incline: 0,
      surface: 'paved' as const, setting: 'dry' as const, oneway: false }],
  };
  const newChart = {
    edition: 'conflict-new',
    vertices: [
      { id: 'g1', label: '新1', x: 0, y: 0, kind: 'gate' as const },
      { id: 'j1', label: '岔', x: 500, y: 0, kind: 'junction' as const },
      { id: 'g2', label: '新2', x: 1000, y: 0, kind: 'gate' as const },
    ],
    trails: [
      { id: 'seg-a', from: 'g1', to: 'j1', distance: 500, width: 225, incline: 0,
        surface: 'paved' as const, setting: 'dry' as const, oneway: false },
      { id: 'seg-b', from: 'j1', to: 'g2', distance: 500, width: 225, incline: 0,
        surface: 'paved' as const, setting: 'dry' as const, oneway: false },
    ],
  };
  const legacy = parseLegacyWorks({
    edition: 'conflict-old', name: 'archive-c',
    orders: [{ id: 'wo-c', trail: 'long', origin: 'oa', direction: 'forward', start: 200, until: 800,
      action: 'close', width: 0, note: '' }],
  });
  const d1 = parseCorrespondence({
    edition: 'conflict-new', name: 'doc-one',
    rows: [
      { id: 'd1a', oldTrail: 'long', oldStart: 0, oldUntil: 500, newTrail: 'seg-a', newStart: 0, newUntil: 500, direction: 'same', note: '' },
      { id: 'd1b', oldTrail: 'long', oldStart: 500, oldUntil: 1000, newTrail: 'seg-b', newStart: 0, newUntil: 500, direction: 'same', note: '' },
    ],
  });
  const d2 = parseCorrespondence({
    edition: 'conflict-new', name: 'doc-two',
    rows: [
      { id: 'd2a', oldTrail: 'long', oldStart: 0, oldUntil: 400, newTrail: 'seg-a', newStart: 0, newUntil: 400, direction: 'same', note: '' },
      { id: 'd2b', oldTrail: 'long', oldStart: 400, oldUntil: 900, newTrail: 'seg-b', newStart: 0, newUntil: 500, direction: 'same', note: '' },
    ],
  });
  const result = analyzeLegacy({ oldChart, newChart, profile: legacyProfile, minute: 1, legacy, maps: [d1, d2] });
  const order = result.report.orders[0]!;
  assert.equal(order.status, 'partial');
  assert.deepEqual(order.pieces.map(p => [p.new.trail, p.new.from, p.new.to]), [['seg-a', 200, 400]]);
  assert.deepEqual(order.unresolved.map(c => [c.reason, c.old.start, c.old.until]), [
    ['conflict', 400, 500], ['conflict', 500, 800],
  ]);
  assert.equal(result.report.summary.conflictCells, 2);
  // 只有达成确切对应的 [200,400] 被封闭；未认定的冲突区间不得被施加限制。
  const fork = result.report.junction.find(j => j.id === 'j1')!;
  const g1Side = fork.sides.find(s => s.side === 'g1')!;
  const g2Side = fork.sides.find(s => s.side === 'g2')!;
  assert.equal(g1Side.reachable, false);
  assert.deepEqual(g1Side.blocked.map(b => [b.parent, b.arcFrom, b.arcTo]), [['seg-a', 200, 400]]);
  assert.equal(g2Side.reachable, true);
  assert.equal(g2Side.distance, 500);
});

test('reversed record direction and reversed correspondence are classified as undetermined', () => {
  const invertedRecord = parseLegacyWorks({
    edition: 'riverside-old', name: 'archive-bad',
    orders: [{ ...legacyOrders.orders[0], id: 'wo-bad-dir', origin: 'west-gate', direction: 'reverse' }],
  });
  const recordCase = analyzeLegacy(input([mapCorrect], invertedRecord));
  const badOrder = recordCase.report.orders[0]!;
  assert.equal(badOrder.status, 'unresolved');
  assert.ok(badOrder.issues.some(i => i.includes('方向颠倒')));
  assert.ok(badOrder.unresolved.every(c => c.reason === 'origin'));
  assert.deepEqual(badOrder.pieces, []);

  const reversedDoc = analyzeLegacy(input([mapReversed], legacyOrders));
  const revOrder = reversedDoc.report.orders[0]!;
  assert.equal(revOrder.pieces.length, 0);
  assert.ok(revOrder.unresolved.length > 0);
  assert.ok(revOrder.unresolved.every(c => c.reason === 'reversed'));
  assert.ok(revOrder.claims.every(c => !c.valid || c.issues.some(i => i.includes('direction'))));
});

test('corrupt correspondence bytes are quarantined as evidence and ranges are distinguished', () => {
  const withBad = analyzeLegacy(input([mapCorrectFile(), corruptByte(mapShiftedFile())]));
  assert.equal(withBad.report.evidence[1]!.status, 'corrupt');
  assert.equal(withBad.report.evidence[1]!.corrupt, true);
  assert.ok(withBad.report.evidence[1]!.error?.message);
  assert.equal(withBad.report.summary.corruptEvidence, 1);
  // 可靠来件 + 图版链仍给出确切范围。
  assert.equal(withBad.report.orders[0]!.status, 'exact');
  assert.equal(withBad.report.orders[0]!.pieces.length, 2);

  const onlyBad = analyzeLegacy(input([corruptByte(mapShiftedFile())]));
  const onlyBadOrder = onlyBad.report.orders[0]!;
  assert.equal(onlyBadOrder.status, 'unresolved');
  assert.ok(onlyBadOrder.unresolved.every(c => c.reason === 'corrupt'));
});

test('records without explicit origin or direction default to the canonical trail start', () => {
  const sparse = parseLegacyWorks({
    edition: 'riverside-old', name: 'sparse-archive',
    orders: [{ id: 'wo-sparse', trail: 'riverside', start: 0, until: 200, action: 'close', width: 0, note: '' }],
  });
  const result = analyzeLegacy(input([mapCorrect], sparse));
  const order = result.report.orders[0]!;
  assert.equal(order.origin, 'west-gate');
  assert.equal(order.direction, 'forward');
  assert.equal(order.status, 'exact');
  assert.deepEqual(order.pieces.map(p => [p.new.trail, p.new.from, p.new.to]), [['rs-west', 0, 200]]);
  // 对应行缺省方向按 same 处理，不影响投影。
  const sparseMap = parseCorrespondence({
    edition: 'riverside-new', name: 'sparse-map',
    rows: [{ id: 'sm-1', oldTrail: 'riverside', oldStart: 0, oldUntil: 500, newTrail: 'rs-west',
      newStart: 0, newUntil: 500, note: '' }],
  });
  const mapped = analyzeLegacy(input([sparseMap], sparse));
  assert.equal(mapped.report.orders[0]!.pieces.length, 1);
});

test('legacy CLI packs, reads, remaps and sheets the scenario with tolerant corruption', async t => {
  const root = await mkdtemp(join(tmpdir(), 'legacy-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const p = Object.fromEntries(['old', 'next', 'profile', 'legacyJson', 'legacyBin', 'mapAJson', 'mapABin',
    'mapBJson', 'mapBBin', 'badBin', 'report', 'sheetOut'].map(x => [x, join(root, x)]));
  await writeFile(p.old!, oldChartFile());
  await writeFile(p.next!, newChartFile());
  await writeFile(p.profile!, JSON.stringify(legacyProfile));
  await writeFile(p.legacyJson!, JSON.stringify(legacyOrders));
  await writeFile(p.mapAJson!, JSON.stringify(mapCorrect));
  await writeFile(p.mapBJson!, JSON.stringify(mapShifted));

  const cli = (args: string[], expected = 0) => {
    const result = spawnSync(process.execPath, ['dist/src/main.js', ...args], { encoding: 'utf8', timeout: 8000 });
    assert.equal(result.status, expected, result.stdout + '\n' + result.stderr);
    return JSON.parse(result.stdout) as any;
  };

  const help = cli(['--help']);
  for (const name of ['pack-legacy', 'pack-map', 'legacy', 'map', 'remap', 'sheet']) {
    assert.ok(help.commands.some((line: string) => line.startsWith(name + ' ')), `help lists ${name}`);
  }
  const packedLegacy = cli(['pack-legacy', p.legacyJson!, p.legacyBin!]);
  assert.equal(packedLegacy.bytes, encodeLegacyWorks(legacyOrders).length);
  const readLegacy = cli(['legacy', p.legacyBin!]);
  assert.equal(readLegacy.orders[0].id, 'wo-cross-01');
  const packedMap = cli(['pack-map', p.mapAJson!, p.mapABin!]);
  assert.equal(packedMap.bytes, encodeCorrespondence(mapCorrect).length);
  const readMap = cli(['map', p.mapABin!]);
  assert.equal(readMap.name, 'survey-correct');
  cli(['pack-map', p.mapBJson!, p.mapBBin!]);
  await writeFile(p.badBin!, corruptByte(mapShiftedFile()));

  const remap = cli(['remap', p.old!, p.next!, p.profile!, '100', p.legacyBin!, p.mapABin!, p.mapBBin!]);
  assert.equal(remap.kind, 'legacy-remap');
  assert.deepEqual(remap.orders[0].pieces.map((x: any) => [x.new.trail, x.new.from, x.new.to]),
    [['rs-west', 360, 500], ['rs-east', 0, 140]]);
  const alias = cli(['correspondence', p.old!, p.next!, p.profile!, '100', p.legacyBin!, p.mapABin!]);
  assert.equal(alias.kind, 'legacy-remap');
  // 仅一份可靠来件 + 图版链同样能裁决出两个确切小段。
  assert.equal(alias.orders[0].pieces.length, 2);
  assert.deepEqual(alias.orders[0].pieces.map((x: any) => [x.new.trail, x.new.from, x.new.to]),
    [['rs-west', 360, 500], ['rs-east', 0, 140]]);

  const sheet = cli(['sheet', p.old!, p.next!, p.profile!, '100', p.legacyBin!, p.mapABin!, p.mapBBin!, 'north-gate', 'fork']);
  assert.equal(sheet.kind, 'legacy-sheet');
  assert.equal(sheet.connected, true);
  assert.equal(sheet.route.distance, 300);
  const cutSheet = cli(['patrol', p.old!, p.next!, p.profile!, '100', p.legacyBin!, p.mapABin!, p.mapBBin!, 'west-gate', 'east-gate']);
  assert.equal(cutSheet.connected, false);

  // 损坏来件不再让整次核查崩溃，而是报告证据状态与未认定范围。
  const corruptRemap = cli(['remap', p.old!, p.next!, p.profile!, '100', p.legacyBin!, p.mapABin!, p.badBin!]);
  assert.equal(corruptRemap.evidence[1].status, 'corrupt');
  assert.equal(corruptRemap.summary.corruptEvidence, 1);

  // 单个 JSON 请求文件也能驱动同一核查。
  const requestPath = join(root, 'request.json');
  await writeFile(requestPath, JSON.stringify({
    oldChart: p.old, newChart: p.next, profile: p.profile, minute: 100,
    legacy: p.legacyBin, maps: [p.mapABin, p.mapBBin],
  }));
  const requested = cli(['remap', requestPath]);
  assert.equal(requested.source, remap.source);
});

test('saved old-map inspection slips still verify against the old chart and works', () => {
  const view = assemble(bayChartFile(), [bayWorkFile()], bayProfile, 11);
  const slip = markWalk(view, 'west', ['ramp', 'shore', 'bend', 'board']);
  const ok = validateSlip(view, slip);
  assert.equal(ok.ok, true);
  assert.equal(ok.distance, 450);
  // 老图档本身的身份与内容未被新子系统改动。
  assert.equal(bayChart.edition, 'bay-v1');
  assert.equal(bayWorks.orders[0]?.id, 'bridge-fix');
  assert.equal(hash(Buffer.from('regression')).length, 32);
});
