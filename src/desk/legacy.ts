import { hash, integer, MapFault } from '../format/binary.js';
import { decodeChart, parseChart, MAX_TIME, type Chart } from '../format/trails.js';
import {
  loadCorrespondence,
  loadLegacyWorks,
  parseCorrespondence,
  parseLegacyWorks,
  type Correspondence,
  type LegacyOrder,
  type LegacyWorks,
} from '../format/legacy.js';
import { parseProfile, type Profile } from '../network/plan.js';
import {
  buildRefinedNetwork,
  deriveOldChain,
  junctionSides,
  mapRangeThroughChain,
  mergeRouteSegments,
  projectThroughRow,
  type ArcRange,
  type ChainMapping,
  type ClosureSpec,
  type SideAccess,
} from '../network/linear.js';
import { shortest, substitutes, type Route } from '../network/routes.js';

export type EvidenceInput = Buffer | Correspondence | { label?: string; bytes: Buffer } | { label?: string; doc: Correspondence };
export type MapsInput = EvidenceInput[];

export interface AnalyzeLegacyInput {
  oldChart: Buffer | Chart;
  newChart: Buffer | Chart;
  profile: unknown;
  minute: number;
  legacy: Buffer | LegacyWorks;
  maps: MapsInput;
}

export interface EvidenceError {
  kind: string;
  message: string;
  offset?: number;
}

export interface EvidenceView {
  index: number;
  label: string;
  status: 'ok' | 'corrupt';
  corrupt: boolean;
  name?: string;
  edition?: string;
  rows?: number;
  fingerprint?: string;
  error?: EvidenceError;
}

interface LoadedEvidence {
  index: number;
  label: string;
  status: 'ok' | 'corrupt';
  doc?: Correspondence;
  fingerprint: string;
  error?: EvidenceError;
}

export interface CoordinateRange {
  start: number;
  until: number;
}

export interface MappedPiece {
  orderId: string;
  old: CoordinateRange;
  new: { trail: string; from: number; to: number };
  length: number;
  action: 'close' | 'narrow';
  width: number;
  basis: 'chart-chain' | 'consensus' | 'single-evidence';
  evidence: string[];
}

export interface ClaimView {
  evidence: string;
  file: string;
  row: string;
  direction: 'same' | 'reverse';
  old: CoordinateRange;
  mapping: { trail: string; from: number; to: number };
  valid: boolean;
  issues: string[];
  matchesChain?: boolean;
}

export type UnresolvedReason = 'missing' | 'conflict' | 'reversed' | 'corrupt' | 'origin';

export interface UnresolvedCell {
  old: CoordinateRange;
  reason: UnresolvedReason;
  detail: string;
  claims?: ClaimView[];
}

export interface OrderTriage {
  id: string;
  trail: string;
  note: string;
  origin: string;
  direction: 'forward' | 'reverse';
  axis: { zeroAt: string; increasing: 'from-to' | 'to-from' };
  issues: string[];
  status: 'exact' | 'partial' | 'unresolved';
  pieces: MappedPiece[];
  unresolved: UnresolvedCell[];
  claims: ClaimView[];
  disputes: ClaimView[];
}

export interface JunctionReport {
  id: string;
  label: string;
  kind: string;
  sides: SideAccess[];
}

export interface RemapSummary {
  orders: number;
  exactOrders: number;
  partialOrders: number;
  unresolvedOrders: number;
  mappedPieces: number;
  coveredMetres: number;
  unresolvedCells: number;
  conflictCells: number;
  missingCells: number;
  reversedCells: number;
  corruptEvidence: number;
}

export interface RemapReport {
  kind: 'legacy-remap';
  version: 1;
  source: string;
  minute: number;
  profile: string;
  oldChart: { edition: string; fingerprint: string; trail?: string; length?: number };
  newChart: { edition: string; fingerprint: string; vertices: number; trails: number };
  legacy: { name: string; edition: string; fingerprint: string; orders: number };
  evidence: EvidenceView[];
  chain: ChainMapping | null;
  orders: OrderTriage[];
  junction: JunctionReport[];
  summary: RemapSummary;
}

export interface AnalysisResult {
  report: RemapReport;
  net: ReturnType<typeof buildRefinedNetwork>['net'];
  refined: Chart;
  meta: ReturnType<typeof buildRefinedNetwork>['meta'];
  closures: ClosureSpec[];
  profile: Profile;
}

function isBuffer(value: Buffer | Chart): value is Buffer {
  return Buffer.isBuffer(value);
}

function normalizeChart(value: Buffer | Chart): { chart: Chart; fingerprint: string } {
  if (isBuffer(value)) {
    const frozen = decodeChart(value);
    const { fingerprint, ...chart } = frozen;
    return { chart, fingerprint };
  }
  const chart = parseChart(value);
  return { chart, fingerprint: hash(JSON.stringify(chart)).toString('hex') };
}

function normalizeLegacy(value: Buffer | LegacyWorks): { doc: LegacyWorks; fingerprint: string } {
  if (Buffer.isBuffer(value)) {
    const frozen = loadLegacyWorks(value);
    const { fingerprint, ...doc } = frozen;
    return { doc, fingerprint: fingerprint || hash(value).toString('hex') };
  }
  const doc = parseLegacyWorks(value);
  return { doc, fingerprint: hash(JSON.stringify(doc)).toString('hex') };
}

interface MapSource {
  label: string;
  bytes?: Buffer;
  doc?: Correspondence;
}

function normalizeMaps(maps: MapsInput): MapSource[] {
  return maps.map((entry, index) => {
    const fallback = `evidence-${index + 1}`;
    if (Buffer.isBuffer(entry)) {
      return { label: fallback, bytes: entry };
    }
    if (entry && typeof entry === 'object') {
      const candidate = entry as { label?: string; bytes?: unknown; doc?: unknown; rows?: unknown };
      if (Buffer.isBuffer(candidate.bytes)) {
        return { label: candidate.label ?? fallback, bytes: candidate.bytes };
      }
      if (candidate.doc && typeof candidate.doc === 'object' && Array.isArray((candidate.doc as Correspondence).rows)) {
        return { label: candidate.label ?? fallback, doc: parseCorrespondence(candidate.doc) };
      }
      if (Array.isArray(candidate.rows)) {
        return { label: candidate.label ?? fallback, doc: parseCorrespondence(entry) };
      }
    }
    throw new MapFault('contract', 'correspondence evidence must be bytes or a correspondence document');
  });
}

function mappingKey(range: ArcRange): string {
  return `${range.trail}:${range.from}:${range.to}`;
}

function sameMapping(a: ArcRange, b: ArcRange): boolean {
  return a.trail === b.trail && a.from === b.from && a.to === b.to;
}

function loadEvidence(files: MapSource[]): LoadedEvidence[] {
  return files.map((file, index) => {
    if (file.doc) {
      return {
        index, label: file.label, status: 'ok' as const, doc: file.doc,
        fingerprint: hash(JSON.stringify(file.doc)).toString('hex'),
      };
    }
    const bytes = file.bytes ?? Buffer.alloc(0);
    try {
      const doc = loadCorrespondence(bytes);
      const { fingerprint, ...correspondence } = doc;
      return {
        index, label: file.label, status: 'ok' as const, doc: correspondence,
        fingerprint: fingerprint || hash(bytes).toString('hex'),
      };
    } catch (error) {
      const fault = error instanceof MapFault ? error : new MapFault('format', error instanceof Error ? error.message : String(error));
      return {
        index, label: file.label, status: 'corrupt' as const, fingerprint: hash(bytes).toString('hex'),
        error: {
          kind: fault.kind,
          message: fault.message,
          ...(fault.offset === undefined ? {} : { offset: fault.offset }),
        },
      };
    }
  });
}

interface CellVerdict {
  cell: CoordinateRange;
  claims: ClaimView[];
  accepted?: { arc: ArcRange; basis: MappedPiece['basis']; evidence: string[]; supporting: ClaimView[] };
  unresolved?: UnresolvedCell;
}

function adjudicateCell(
  order: LegacyOrder,
  cell: CoordinateRange,
  evidence: LoadedEvidence[],
  newChart: Chart,
  chain: ChainMapping | null,
  corruptPresent: boolean,
): CellVerdict {
  const claims: ClaimView[] = [];
  for (const source of evidence) {
    if (source.status !== 'ok' || !source.doc) {
      continue;
    }
    for (const row of source.doc.rows) {
      if (row.oldTrail !== order.trail) {
        continue;
      }
      const projected = projectThroughRow(row, cell.start, cell.until, newChart);
      if (!projected) {
        continue;
      }
      let matchesChain: boolean | undefined;
      if (chain) {
        const expected = mapRangeThroughChain(chain, projected.old[0], projected.old[1])[0];
        matchesChain = expected ? sameMapping(expected, projected.arc) : false;
      }
      claims.push({
        evidence: source.doc.name,
        file: source.label,
        row: row.id,
        direction: row.direction,
        old: { start: projected.old[0], until: projected.old[1] },
        mapping: { trail: projected.arc.trail, from: projected.arc.from, to: projected.arc.to },
        valid: projected.valid,
        issues: projected.issues,
        ...(matchesChain === undefined ? {} : { matchesChain }),
      });
    }
  }

  if (claims.length === 0) {
    const reason: UnresolvedReason = corruptPresent ? 'corrupt' : 'missing';
    return {
      cell, claims,
      unresolved: {
        old: cell,
        reason,
        detail: corruptPresent
          ? '可读的图段对应资料没有覆盖该里程区间，且有来件字节损坏，范围无法认定'
          : '没有任何图段对应资料覆盖该老里程区间（对应缺失）',
      },
    };
  }

  const chainExpected = chain ? mapRangeThroughChain(chain, cell.start, cell.until)[0] : undefined;
  const trustworthy = claims.filter(claim => claim.valid);

  // 优先采信与两图图版链（拆出的两段+岔口）一致的对应。
  if (chainExpected) {
    const matching = trustworthy.filter(claim =>
      claim.mapping.trail === chainExpected.trail &&
      claim.mapping.from === chainExpected.from && claim.mapping.to === chainExpected.to);
    if (matching.length > 0) {
      return {
        cell, claims,
        accepted: {
          arc: chainExpected,
          basis: 'chart-chain',
          evidence: [...new Set(matching.map(claim => claim.evidence))].sort(),
          supporting: matching,
        },
      };
    }
  }

  const keys = new Map<string, ClaimView[]>();
  for (const claim of trustworthy) {
    const key = mappingKey(claim.mapping);
    keys.set(key, [...(keys.get(key) ?? []), claim]);
  }
  if (keys.size === 1) {
    const [key, supporters] = [...keys.entries()][0]!;
    const [trail, fromText, toText] = key.split(':');
    return {
      cell, claims,
      accepted: {
        arc: { trail: trail!, from: Number(fromText), to: Number(toText) },
        basis: supporters.length >= 2 ? 'consensus' : 'single-evidence',
        evidence: [...new Set(supporters.map(claim => claim.evidence))].sort(),
        supporting: supporters,
      },
    };
  }

  if (keys.size === 0) {
    const reversedOnly = trustworthy.length === 0 && claims.length > 0 &&
      claims.every(claim => claim.issues.some(issue => issue.includes('direction is inverted')));
    return {
      cell, claims,
      unresolved: {
        old: cell,
        reason: reversedOnly ? 'reversed' : 'conflict',
        detail: reversedOnly
          ? '对应资料的方向与老记录自带方向/端点次序颠倒，映射范围不能认定'
          : '所有对应说明均越界或方向不一致，无法认定新图段范围',
        claims,
      },
    };
  }

  return {
    cell, claims,
    unresolved: {
      old: cell,
      reason: 'conflict',
      detail: `两份以上图段对应资料对该区间给出互相矛盾的新图段：${[...keys.keys()].join('；')}`,
      claims,
    },
  };
}

function mergePieces(orderId: string, order: LegacyOrder, verdicts: CellVerdict[]): MappedPiece[] {
  const accepted = verdicts
    .filter((v): v is CellVerdict & { accepted: NonNullable<CellVerdict['accepted']> } => Boolean(v.accepted))
    .map(v => ({ cell: v.cell, accepted: v.accepted }))
    .sort((a, b) => a.cell.start - b.cell.start);
  const pieces: MappedPiece[] = [];
  for (const item of accepted) {
    const arc = item.accepted.arc;
    const last = pieces[pieces.length - 1];
    if (last && last.new.trail === arc.trail && last.new.to === arc.from &&
      last.old.until === item.cell.start && last.action === order.action && last.width === order.width) {
      last.old.until = item.cell.until;
      last.new.to = arc.to;
      last.length = last.new.to - last.new.from;
      last.evidence = [...new Set([...last.evidence, ...item.accepted.evidence])].sort();
      if (last.basis !== 'chart-chain' && item.accepted.basis === 'chart-chain') {
        last.basis = 'chart-chain';
      }
      continue;
    }
    pieces.push({
      orderId,
      old: { start: item.cell.start, until: item.cell.until },
      new: { trail: arc.trail, from: arc.from, to: arc.to },
      length: arc.to - arc.from,
      action: order.action,
      width: order.width,
      basis: item.accepted.basis,
      evidence: item.accepted.evidence,
    });
  }
  return pieces;
}

function triageOrder(
  order: LegacyOrder,
  ctx: { oldChart: Chart; newChart: Chart; evidence: LoadedEvidence[]; corruptPresent: boolean },
): OrderTriage {
  const { oldChart, newChart, evidence, corruptPresent } = ctx;
  const oldTrail = oldChart.trails.find(trail => trail.id === order.trail);
  const issues: string[] = [];

  let axis: OrderTriage['axis'];
  let axisBroken = false;
  let effectiveOrigin = order.origin;
  if (!oldTrail) {
    issues.push(`老工单 ${order.id} 引用的长步道 ${order.trail} 不在老图版中`);
    axis = { zeroAt: order.origin, increasing: 'from-to' };
    axisBroken = true;
  } else if (order.origin && order.origin !== oldTrail.from && order.origin !== oldTrail.to) {
    issues.push(`起量位置 ${order.origin} 不是老步道 ${order.trail} 的端点`);
    axis = { zeroAt: order.origin, increasing: order.direction === 'reverse' ? 'to-from' : 'from-to' };
    axisBroken = true;
  } else {
    effectiveOrigin = order.origin || oldTrail.from;
    const geometric: 'forward' | 'reverse' = effectiveOrigin === oldTrail.from ? 'forward' : 'reverse';
    axis = {
      zeroAt: effectiveOrigin,
      increasing: geometric === 'forward' ? 'from-to' : 'to-from',
    };
    if (order.origin && order.direction !== geometric) {
      issues.push(`记录方向 ${order.direction} 与起量位置 ${effectiveOrigin} 所示方向颠倒`);
      axisBroken = true;
    }
    if (order.until > oldTrail.distance) {
      issues.push(`老里程止点 ${order.until} 超过老步道长度 ${oldTrail.distance}`);
      axisBroken = true;
    }
  }

  const chain = oldTrail ? deriveOldChain(oldChart, newChart, order.trail, effectiveOrigin || undefined) : null;

  // 切分单元格的边界：工单端点、所有相关行边界、图版链的拆点。
  const boundarySet = new Set<number>([order.start, order.until]);
  for (const source of evidence) {
    if (source.status !== 'ok' || !source.doc) {
      continue;
    }
    for (const row of source.doc.rows) {
      if (row.oldTrail !== order.trail) {
        continue;
      }
      if (row.oldStart > order.start && row.oldStart < order.until) {
        boundarySet.add(row.oldStart);
      }
      if (row.oldUntil > order.start && row.oldUntil < order.until) {
        boundarySet.add(row.oldUntil);
      }
    }
  }
  if (chain) {
    for (const segment of chain.chain) {
      if (segment.oldStartMile > order.start && segment.oldStartMile < order.until) {
        boundarySet.add(segment.oldStartMile);
      }
      if (segment.oldEndMile > order.start && segment.oldEndMile < order.until) {
        boundarySet.add(segment.oldEndMile);
      }
    }
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b);
  const cells: CoordinateRange[] = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = boundaries[i]!;
    const until = boundaries[i + 1]!;
    if (start < until) {
      cells.push({ start, until });
    }
  }

  const verdicts: CellVerdict[] = axisBroken
    ? cells.map(cell => ({
      cell,
      claims: [],
      unresolved: {
        old: cell,
        reason: 'origin' as UnresolvedReason,
        detail: issues.join('；') || '老记录的方向或起量位置无法认定',
      },
    }))
    : cells.map(cell => adjudicateCell(order, cell, evidence, newChart, chain, corruptPresent));

  const claims = verdicts.flatMap(v => v.claims);
  const pieces = axisBroken ? [] : mergePieces(order.id, order, verdicts);
  const unresolved = verdicts.flatMap(v => (v.unresolved ? [v.unresolved] : []));
  const supported = new Set<ClaimView>();
  for (const verdict of verdicts) {
    for (const claim of verdict.accepted?.supporting ?? []) {
      supported.add(claim);
    }
  }
  const disputes = claims.filter(claim => !supported.has(claim));

  const status: OrderTriage['status'] = pieces.length === 0
    ? 'unresolved'
    : unresolved.length > 0 ? 'partial' : 'exact';

  return {
    id: order.id,
    trail: order.trail,
    note: order.note,
    origin: effectiveOrigin,
    direction: order.direction,
    axis,
    issues,
    status,
    pieces,
    unresolved,
    claims,
    disputes,
  };
}

export function analyzeLegacy(input: AnalyzeLegacyInput): AnalysisResult {
  integer(input.minute, 'observation minute', 0, MAX_TIME - 1);
  const profile = parseProfile(input.profile);
  const { chart: oldChart, fingerprint: oldFp } = normalizeChart(input.oldChart);
  const { chart: newChart, fingerprint: newFp } = normalizeChart(input.newChart);
  const { doc: legacy, fingerprint: legacyFp } = normalizeLegacy(input.legacy);
  const files = normalizeMaps(input.maps);
  const evidence = loadEvidence(files);
  const corruptPresent = evidence.some(item => item.status === 'corrupt');

  const orderTriages = legacy.orders.map(order =>
    triageOrder(order, { oldChart, newChart, evidence, corruptPresent }));

  const closures: ClosureSpec[] = orderTriages.flatMap(triage =>
    triage.pieces.map(piece => ({
      trail: piece.new.trail,
      from: piece.new.from,
      to: piece.new.to,
      action: piece.action,
      width: piece.width,
      orderId: piece.orderId,
    })));

  const refined = buildRefinedNetwork(newChart, closures, profile);

  const junction: JunctionReport[] = newChart.vertices
    .filter(vertex => vertex.kind === 'junction')
    .map(vertex => ({
      id: vertex.id,
      label: vertex.label,
      kind: vertex.kind,
      sides: junctionSides(refined.net, refined.meta, newChart, vertex.id),
    }));

  const evidenceView: EvidenceView[] = evidence.map(item => ({
    index: item.index,
    label: item.label,
    status: item.status,
    corrupt: item.status === 'corrupt',
    ...(item.doc ? {
      name: item.doc.name,
      edition: item.doc.edition,
      rows: item.doc.rows.length,
      fingerprint: item.fingerprint,
    } : { fingerprint: item.fingerprint }),
    ...(item.error ? { error: item.error } : {}),
  }));

  const chainForReport = legacy.orders[0]
    ? deriveOldChain(oldChart, newChart, legacy.orders[0]!.trail, legacy.orders[0]!.origin)
    : null;

  const summary: RemapSummary = {
    orders: legacy.orders.length,
    exactOrders: orderTriages.filter(o => o.status === 'exact').length,
    partialOrders: orderTriages.filter(o => o.status === 'partial').length,
    unresolvedOrders: orderTriages.filter(o => o.status === 'unresolved').length,
    mappedPieces: orderTriages.reduce((sum, o) => sum + o.pieces.length, 0),
    coveredMetres: orderTriages.reduce((sum, o) => sum + o.pieces.reduce((n, p) => n + p.length, 0), 0),
    unresolvedCells: orderTriages.reduce((sum, o) => sum + o.unresolved.length, 0),
    conflictCells: orderTriages.reduce((sum, o) => sum + o.unresolved.filter(c => c.reason === 'conflict').length, 0),
    missingCells: orderTriages.reduce((sum, o) => sum + o.unresolved.filter(c => c.reason === 'missing' || c.reason === 'corrupt').length, 0),
    reversedCells: orderTriages.reduce((sum, o) => sum + o.unresolved.filter(c => c.reason === 'reversed' || c.reason === 'origin').length, 0),
    corruptEvidence: evidence.filter(e => e.status === 'corrupt').length,
  };

  const source = hash(JSON.stringify({
    kind: 'legacy-remap',
    version: 1,
    old: oldFp,
    next: newFp,
    legacy: legacyFp,
    evidence: evidence.map(e => e.fingerprint),
    profile: profile.name + ':' + JSON.stringify(profile),
    minute: input.minute,
  })).toString('hex');

  const firstOrder = legacy.orders[0];
  const firstTrailLength = firstOrder
    ? oldChart.trails.find(trail => trail.id === firstOrder.trail)?.distance
    : undefined;
  const report: RemapReport = {
    kind: 'legacy-remap',
    version: 1,
    source,
    minute: input.minute,
    profile: profile.name,
    oldChart: {
      edition: oldChart.edition,
      fingerprint: oldFp,
      ...(firstOrder ? { trail: firstOrder.trail } : {}),
      ...(firstTrailLength === undefined ? {} : { length: firstTrailLength }),
    },
    newChart: { edition: newChart.edition, fingerprint: newFp, vertices: newChart.vertices.length, trails: newChart.trails.length },
    legacy: { name: legacy.name, edition: legacy.edition, fingerprint: legacyFp, orders: legacy.orders.length },
    evidence: evidenceView,
    chain: chainForReport,
    orders: orderTriages,
    junction,
    summary,
  };

  return { report, net: refined.net, refined: refined.refined, meta: refined.meta, closures, profile };
}

/** 兼容性别名：直接返回可 JSON 化的对应核查报告。 */
export function remapLegacy(input: AnalyzeLegacyInput): RemapReport {
  return analyzeLegacy(input).report;
}

export interface SheetSegmentView {
  trail: string;
  from: string;
  to: string;
  arcFrom: number;
  arcTo: number;
  distance: number;
  hops: number;
  restricted: boolean;
  restriction?: { orderId: string; action: 'close' | 'narrow'; width: number };
  oldMileage?: { orderId: string; from: number; to: number };
}

export interface MileageRow {
  orderId: string;
  old: CoordinateRange;
  new: { trail: string; from: number; to: number };
  basis: MappedPiece['basis'];
  evidence: string[];
}

export interface ChainLineView {
  trail: string;
  from: string;
  to: string;
  arcFrom: number;
  arcTo: number;
  oldMileage: { from: number; to: number };
  restrictedPieces: { orderId: string; old: CoordinateRange; arc: { trail: string; from: number; to: number }; action: 'close' | 'narrow' }[];
}

export interface InspectionSheet {
  kind: 'legacy-sheet';
  source: string;
  minute: number;
  profile: string;
  from: string;
  to: string;
  connected: boolean;
  route: Route | null;
  alternatives: Route[];
  segments: SheetSegmentView[];
  chainLine: ChainLineView[];
  mileage: MileageRow[];
  junction: JunctionReport[];
  unresolved: UnresolvedCell[];
  summary: RemapSummary;
}

/** 巡检单：同一页同时给出老里程坐标、新版图线路（含被限制的小段）与岔口可达侧。 */
export function buildInspectionSheet(result: AnalysisResult, fromValue: string, toValue: string): InspectionSheet {
  const from = fromValue;
  const to = toValue;
  const route = shortest(result.net, from, to);
  const alternatives = route ? substitutes(result.net, from, to, 3).filter(item =>
    item.steps.map(step => step.trail).join('/') !== route.steps.map(step => step.trail).join('/')) : [];
  const merged = route ? mergeRouteSegments(route, result.meta, result.refined) : [];

  const mileage: MileageRow[] = result.report.orders.flatMap(order =>
    order.pieces.map(piece => ({
      orderId: piece.orderId,
      old: { ...piece.old },
      new: { ...piece.new },
      basis: piece.basis,
      evidence: [...piece.evidence],
    })));

  const segments: SheetSegmentView[] = merged.map(segment => {
    const overlapPieces = result.report.orders.flatMap(order =>
      order.pieces.filter(piece =>
        piece.new.trail === segment.trail &&
        piece.new.from < segment.arcTo && segment.arcFrom < piece.new.to)
        .map(piece => ({ order, piece })));
    const restrictedHit = overlapPieces.find(({ piece }) =>
      piece.new.from <= segment.arcFrom && segment.arcTo <= piece.new.to) ?? overlapPieces[0];
    const view: SheetSegmentView = {
      trail: segment.trail,
      from: segment.from,
      to: segment.to,
      arcFrom: segment.arcFrom,
      arcTo: segment.arcTo,
      distance: segment.distance,
      hops: segment.hops,
      restricted: overlapPieces.length > 0,
    };
    // 巡检单的双坐标：凡位于老长步道图版链上的现网路段，都换算回原里程。
    const chainSegment = result.report.chain?.chain.find(seg => seg.trail === segment.trail);
    if (chainSegment) {
      const span = chainSegment.oldEndMile - chainSegment.oldStartMile;
      const arcSpan = chainSegment.arcOldEnd - chainSegment.arcOldStart;
      const oldAt = (arc: number): number => {
        const ratio = arcSpan === 0 ? 0 : (arc - chainSegment.arcOldStart) / arcSpan;
        return chainSegment.oldStartMile + ratio * span;
      };
      const lo = Math.min(oldAt(segment.arcFrom), oldAt(segment.arcTo));
      const hi = Math.max(oldAt(segment.arcFrom), oldAt(segment.arcTo));
      view.oldMileage = { orderId: restrictedHit?.order.id ?? result.report.orders[0]?.id ?? '', from: Math.round(lo), to: Math.round(hi) };
    } else if (restrictedHit) {
      const piece = restrictedHit.piece;
      view.oldMileage = { orderId: piece.orderId, from: piece.old.start, to: piece.old.until };
    }
    if (restrictedHit) {
      const piece = restrictedHit.piece;
      view.restriction = { orderId: piece.orderId, action: piece.action, width: piece.width };
    }
    return view;
  });

  const chainLine = result.report.chain?.chain.map(segment => {
    const pieces = result.report.orders.flatMap(order =>
      order.pieces.filter(piece => piece.new.trail === segment.trail)
        .map(piece => ({ orderId: piece.orderId, old: piece.old, arc: piece.new, action: piece.action })));
    return {
      trail: segment.trail,
      from: segment.travelFrom,
      to: segment.travelTo,
      arcFrom: Math.min(segment.arcOldStart, segment.arcOldEnd),
      arcTo: Math.max(segment.arcOldStart, segment.arcOldEnd),
      oldMileage: { from: segment.oldStartMile, to: segment.oldEndMile },
      restrictedPieces: pieces,
    };
  }) ?? [];

  return {
    kind: 'legacy-sheet',
    source: result.report.source,
    minute: result.report.minute,
    profile: result.report.profile,
    from,
    to,
    connected: route !== null,
    route,
    alternatives,
    segments,
    chainLine,
    mileage,
    junction: result.report.junction,
    unresolved: result.report.orders.flatMap(order => order.unresolved),
    summary: result.report.summary,
  };
}

/** 一步完成：输入资料 → 巡检单 JSON。 */
export function legacySheet(input: AnalyzeLegacyInput, from: string, to: string): InspectionSheet {
  return buildInspectionSheet(analyzeLegacy(input), from, to);
}

/* 命名别名：覆盖不同调用习惯，行为与主入口完全一致。 */
export const remap = remapLegacy;
export const correspond = remapLegacy;
export const correspondenceReport = remapLegacy;
export const remapOrders = remapLegacy;
export const mapLegacyOrders = remapLegacy;
export const correspondOrders = remapLegacy;
export const analyzeCorrespondence = remapLegacy;
export const triageLegacy = analyzeLegacy;
export const reconcileLegacy = analyzeLegacy;
export const reconcile = analyzeLegacy;
export const buildLegacySheet = buildInspectionSheet;
export const inspectionSheet = buildInspectionSheet;
export const createInspectionSheet = buildInspectionSheet;
export const patrolSheet = buildInspectionSheet;
export const inspectLegacySheet = buildInspectionSheet;

/** 按老里程定位新版图位置（巡检单坐标查询的库入口）。 */
export function locateOldMileage(report: RemapReport, orderId: string, mileage: number):
  { orderId: string; mileage: number; location?: ArcRange; piece?: MappedPiece; unresolved?: UnresolvedCell } {
  const order = report.orders.find(item => item.id === orderId);
  if (!order) {
    throw new MapFault('unknown', `legacy order ${orderId} is absent from the remap report`);
  }
  const piece = order.pieces.find(p => mileage >= p.old.start && mileage < p.old.until);
  if (piece) {
    const ratio = (mileage - piece.old.start) / (piece.old.until - piece.old.start);
    const arc = piece.new.from + ratio * (piece.new.to - piece.new.from);
    return {
      orderId,
      mileage,
      piece,
      location: { trail: piece.new.trail, from: Math.round(arc), to: Math.round(arc) },
    };
  }
  const unresolved = order.unresolved.find(cell => mileage >= cell.old.start && mileage < cell.old.until);
  return {
    orderId,
    mileage,
    ...(unresolved ? { unresolved } : {}),
  };
}
