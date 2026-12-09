import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  legacyProfile, legacyOldChart, legacyNewChart, legacyOrders, tailOrders, mapCorrect, mapShifted,
  oldChartFile, newChartFile, legacyFile, mapCorrectFile, mapShiftedFile,
  mapPartialFile, mapReversedFile, tailLegacyFile,
} from './legacy.js';
import { analyzeLegacy, buildInspectionSheet } from '../src/desk/legacy.js';
import { chartFile as bayChartFile, workFile as bayWorkFile, profile as bayProfile } from './fixtures.js';

const home = await mkdtemp(join(tmpdir(), 'legacy-review-'));
const path = Object.fromEntries([
  'oldChart', 'newChart', 'legacy', 'mapA', 'mapB', 'mapBad', 'mapPartial', 'mapReversed',
  'tailLegacy', 'profile', 'bayChart', 'bayWorks', 'bayProfile', 'walk', 'slip',
].map(name => [name, join(home, name)]));

function run(args: string[], expected = 0) {
  const result = spawnSync(process.execPath, ['dist/src/main.js', ...args], { encoding: 'utf8', timeout: 6000 });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, expected, result.stdout + '\n' + result.stderr);
  return JSON.parse(result.stdout);
}

try {
  await writeFile(path.oldChart, oldChartFile());
  await writeFile(path.newChart, newChartFile());
  await writeFile(path.legacy, legacyFile());
  await writeFile(path.mapA, mapCorrectFile());
  await writeFile(path.mapB, mapShiftedFile());
  await writeFile(path.mapPartial, mapPartialFile());
  await writeFile(path.mapReversed, mapReversedFile());
  await writeFile(path.tailLegacy, tailLegacyFile());
  await writeFile(path.profile, JSON.stringify(legacyProfile));
  // 字节损坏的来件：翻转正文一个字节，外层摘要必然失配。
  const bad = mapShiftedFile();
  bad[40] ^= 0xff;
  await writeFile(path.mapBad, bad);
  await writeFile(path.bayChart, bayChartFile());
  await writeFile(path.bayWorks, bayWorkFile());
  await writeFile(path.bayProfile, JSON.stringify(bayProfile));
  await writeFile(path.walk, JSON.stringify({ origin: 'west', trails: ['ramp', 'shore', 'bend', 'board'] }));

  // 1) 两份矛盾资料下的核查报告：图版链 + 一致来件给出确切小分段，矛盾说法留证。
  const remap = run(['remap', path.oldChart, path.newChart, path.profile, '100', path.legacy, path.mapA, path.mapB]);
  const order = remap.orders[0];
  assert.equal(order.status, 'exact');
  assert.deepEqual(order.pieces.map((p: any) => [p.new.trail, p.new.from, p.new.to]),
    [['rs-west', 360, 500], ['rs-east', 0, 140]]);
  assert.equal(remap.summary.coveredMetres, 280);
  assert.ok(order.disputes.some((c: any) => c.row === 'cb-1' && !c.valid));
  assert.ok(order.disputes.some((c: any) => c.row === 'cb-2' && c.matchesChain === false));

  const fork = remap.junction.find((j: any) => j.id === 'fork');
  const reachableSides = Object.fromEntries(fork.sides.map((s: any) => [s.side, s.reachable]));
  assert.deepEqual(reachableSides, { 'north-gate': true, 'east-gate': false, 'west-gate': false });
  const bypassSide = fork.sides.find((s: any) => s.trail === 'bypass');
  assert.equal(bypassSide.distance, 300);
  const westSide = fork.sides.find((s: any) => s.trail === 'rs-west');
  assert.deepEqual(westSide.blocked.map((b: any) => [b.parent, b.arcFrom, b.arcTo, b.orders]),
    [['rs-west', 360, 500, ['wo-cross-01']]]);

  // 别名命令与请求文件模式可用。
  const alias = run(['correspond', path.oldChart, path.newChart, path.profile, '100', path.legacy, path.mapA]);
  assert.equal(alias.kind, 'legacy-remap');
  const requestFile = join(home, 'request.json');
  await writeFile(requestFile, JSON.stringify({
    oldChart: path.oldChart, newChart: path.newChart, profile: path.profile, minute: 100,
    legacy: path.legacy, maps: [path.mapA, path.mapB],
  }));
  const viaRequest = run(['remap', requestFile]);
  assert.equal(viaRequest.source, remap.source);

  // 2) 巡检单同时给出原里程、现网线路与岔口可达侧。
  const sheetNorth = run(['sheet', path.oldChart, path.newChart, path.profile, '100', path.legacy, path.mapA, path.mapB, 'north-gate', 'fork']);
  assert.equal(sheetNorth.connected, true);
  assert.deepEqual(sheetNorth.segments.map((s: any) => s.trail), ['bypass']);
  assert.equal(sheetNorth.chainLine.length, 2);
  assert.deepEqual(sheetNorth.chainLine.map((l: any) => [l.trail, l.oldMileage.from, l.oldMileage.to]),
    [['rs-west', 0, 500], ['rs-east', 500, 1000]]);
  const sheetCross = run(['sheet', path.oldChart, path.newChart, path.profile, '100', path.legacy, path.mapA, path.mapB, 'west-gate', 'east-gate']);
  assert.equal(sheetCross.connected, false);
  assert.equal(sheetCross.mileage.length, 2);
  assert.deepEqual(sheetCross.mileage.map((m: any) => [m.old.start, m.old.until, m.new.trail, m.new.from, m.new.to]),
    [[360, 500, 'rs-west', 360, 500], [500, 640, 'rs-east', 0, 140]]);

  // 3) 字节损坏的来件被收容为证据状态，报告仍产出且区分未能认定的范围。
  const corrupt = run(['remap', path.oldChart, path.newChart, path.profile, '100', path.legacy, path.mapA, path.mapBad]);
  assert.equal(corrupt.evidence[1].status, 'corrupt');
  assert.equal(corrupt.summary.corruptEvidence, 1);
  assert.equal(corrupt.orders[0].status, 'exact');

  // 4) 对应缺失：尾部工单的 800-900m 没有资料覆盖，明确列为未能认定。
  const missing = analyzeLegacy({
    oldChart: legacyOldChart, newChart: legacyNewChart, profile: legacyProfile, minute: 100,
    legacy: tailOrders, maps: [mapPartialFile()],
  }).report;
  const tail = missing.orders[0];
  assert.equal(tail.status, 'unresolved');
  assert.equal(tail.unresolved[0].reason, 'missing');
  assert.deepEqual(tail.unresolved[0].old, { start: 800, until: 900 });

  // 5) 方向颠倒：声明与端点次序矛盾的资料不能认定范围。
  const reversed = analyzeLegacy({
    oldChart: legacyOldChart, newChart: legacyNewChart, profile: legacyProfile, minute: 100,
    legacy: legacyOrders, maps: [mapReversedFile()],
  }).report;
  assert.ok(reversed.orders[0].unresolved.every((cell: any) => cell.reason === 'reversed'));
  assert.equal(reversed.orders[0].pieces.length, 0);

  // 6) 库入口与巡检单对象一致。
  const live = analyzeLegacy({
    oldChart: legacyOldChart, newChart: legacyNewChart, profile: legacyProfile, minute: 100,
    legacy: legacyOrders, maps: [mapCorrect, mapShifted],
  });
  const sheet = buildInspectionSheet(live, 'north-gate', 'fork');
  assert.equal(sheet.connected, true);
  assert.equal(sheet.junction[0]?.sides.find((s: any) => s.side === 'north-gate')?.reachable, true);

  // 7) 已保存的老图巡检仍能用老图与老工区资料复核（回归既有 mark/check）。
  run(['mark', path.bayChart, path.bayProfile, '11', path.walk, path.slip, path.bayWorks]);
  const check = run(['check', path.bayChart, path.bayProfile, '11', path.slip, path.bayWorks]);
  assert.equal(check.ok, true);

  console.log(JSON.stringify({
    mapped: order.pieces.map((p: any) => `${p.new.trail}:${p.new.from}-${p.new.to}`),
    junctionReachable: reachableSides,
    bypassMetres: bypassSide.distance,
    sheetNorth: sheetNorth.route.distance,
    corruptEvidence: corrupt.summary.corruptEvidence,
    missingRange: tail.unresolved[0].old,
    reversedCells: reversed.orders[0].unresolved.length,
    oldSlipRecheck: check.ok,
  }));
} finally {
  await rm(home, { recursive: true, force: true });
}
