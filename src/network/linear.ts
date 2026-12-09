import { MapFault } from '../format/binary.js';
import { MAX_TIME, type Chart, type Trail, type Vertex } from '../format/trails.js';
import type { MapRow } from '../format/legacy.js';
import type { Profile, State } from './plan.js';
import { routeMap, shortest, reachable, type Route, type RouteMap } from './routes.js';
import type { LegacyOrder } from '../format/legacy.js';

/** 新图段上的弧长区间，坐标自该 trail 的 from 端点量起，保证 from<=to。 */
export interface ArcRange {
  trail: string;
  from: number;
  to: number;
}

export interface SliceMeta {
  subId: string;
  parent: string;
  arcFrom: number;
  arcTo: number;
}

export interface ClosureSpec extends ArcRange {
  action: 'close' | 'narrow';
  width: number;
  orderId: string;
}

export interface ProjectedCell {
  old: [number, number];
  arc: ArcRange;
  /** 与 old 下端/上端对应的原始弧坐标（保留方向，可能 from>to）。 */
  rawLow: number;
  rawHigh: number;
  valid: boolean;
  issues: string[];
}

export function syntheticVertexId(parent: string, at: number): string {
  return `syn:${parent}:${at}`;
}

/** 收集每条新段上需要切开的里程坐标（闭区间端点即切分点）。 */
export function subdivisionCuts(chart: Chart, ranges: ArcRange[]): Map<string, number[]> {
  const cuts = new Map<string, number[]>();
  for (const trail of chart.trails) {
    const set = new Set<number>([0, trail.distance]);
    for (const range of ranges) {
      if (range.trail !== trail.id) {
        continue;
      }
      if (range.from > 0 && range.from < trail.distance) {
        set.add(range.from);
      }
      if (range.to > 0 && range.to < trail.distance) {
        set.add(range.to);
      }
    }
    cuts.set(trail.id, [...set].sort((a, b) => a - b));
  }
  return cuts;
}

function interpolatedVertex(a: Vertex, b: Vertex, ratio: number, id: string, label: string): Vertex {
  const r = Math.max(0, Math.min(1, ratio));
  return {
    id,
    label,
    x: Math.round(a.x + (b.x - a.x) * r),
    y: Math.round(a.y + (b.y - a.y) * r),
    kind: 'junction',
  };
}

/**
 * 把新图按覆盖区间切成原子小段：区间外的部分保持通行属性，
 * 只有被工单实际覆盖的切片会在后续被加上限制。岔口节点与旁路不被改动。
 */
export function refineChart(chart: Chart, ranges: ArcRange[]): { chart: Chart; meta: Map<string, SliceMeta> } {
  const cuts = subdivisionCuts(chart, ranges);
  const vertices = [...chart.vertices];
  const known = new Map(vertices.map(v => [v.id, v]));
  const meta = new Map<string, SliceMeta>();
  const trails: Trail[] = [];
  for (const parent of chart.trails) {
    const points = cuts.get(parent.id)!;
    const aVertex = known.get(parent.from)!;
    const bVertex = known.get(parent.to)!;
    const coordinateAt = (arc: number): string => {
      if (arc === 0) {
        return parent.from;
      }
      if (arc === parent.distance) {
        return parent.to;
      }
      const id = syntheticVertexId(parent.id, arc);
      if (!known.has(id)) {
        const vertex = interpolatedVertex(aVertex, bVertex, arc / parent.distance, id,
          `${parent.id} 里程 ${arc}m 分界`);
        vertices.push(vertex);
        known.set(id, vertex);
      }
      return id;
    };
    for (let i = 0; i < points.length - 1; i += 1) {
      const arcFrom = points[i]!;
      const arcTo = points[i + 1]!;
      // 整条段没有被切开时保留原 trail id，巡检单/路线里看到的就是新版图段编号。
      const subId = arcFrom === 0 && arcTo === parent.distance
        ? parent.id
        : `${parent.id}@${arcFrom}-${arcTo}`;
      trails.push({
        id: subId,
        from: coordinateAt(arcFrom),
        to: coordinateAt(arcTo),
        distance: arcTo - arcFrom,
        width: parent.width,
        incline: parent.incline,
        surface: parent.surface,
        setting: parent.setting,
        oneway: parent.oneway,
      });
      meta.set(subId, { subId, parent: parent.id, arcFrom, arcTo });
    }
  }
  return { chart: { edition: `${chart.edition}@mileage`, vertices, trails }, meta };
}

function legacyPseudoOrder(orderId: string, parentTrail: string, action: 'close' | 'narrow', width: number) {
  return { id: orderId, trail: parentTrail, start: 0, until: MAX_TIME, action, width, note: 'legacy mileage work order' };
}

/** 在细分图上构建与既有路由引擎兼容的 RouteMap，覆盖切片带上精确限制。 */
export function buildRefinedNetwork(
  chart: Chart,
  closures: ClosureSpec[],
  profile: Profile,
): { net: RouteMap; refined: Chart; meta: Map<string, SliceMeta> } {
  const ranges = closures.map(({ trail, from, to }) => ({ trail, from, to }));
  const { chart: refined, meta } = refineChart(chart, ranges);
  const states = new Map<string, State>();
  for (const sub of refined.trails) {
    const info = meta.get(sub.id)!;
    const hits = closures.filter(c =>
      c.trail === info.parent && c.from <= info.arcFrom && info.arcTo <= c.to);
    const state: State = { trail: sub, width: sub.width, closed: false, orders: [] };
    for (const hit of hits) {
      state.closed ||= hit.action === 'close';
      state.width = Math.min(state.width, hit.width);
      state.orders.push(legacyPseudoOrder(hit.orderId, info.parent, hit.action, hit.width) as State['orders'][number]);
    }
    states.set(sub.id, state);
  }
  return { net: routeMap({ ...refined, fingerprint: 'legacy-mileage-refined' }, states, profile), refined, meta };
}

/** 把一个老里程单元格按某行对应关系线性投影到新段弧长区间。 */
export function projectThroughRow(row: MapRow, low: number, high: number, newChart: Chart): ProjectedCell | null {
  const a = Math.max(low, row.oldStart);
  const b = Math.min(high, row.oldUntil);
  if (a >= b) {
    return null;
  }
  const span = row.oldUntil - row.oldStart;
  const q = (m: number): number => row.newStart + ((m - row.oldStart) * (row.newUntil - row.newStart)) / span;
  const qa = q(a);
  const qb = q(b);
  const issues: string[] = [];
  if (!Number.isFinite(qa) || !Number.isFinite(qb)) {
    issues.push('non-finite mileage projection');
  }
  const trail = newChart.trails.find(item => item.id === row.newTrail);
  if (!trail) {
    issues.push(`new segment ${row.newTrail} is absent from the new chart`);
  } else {
    for (const [label, value] of [['low', qa], ['high', qb]] as const) {
      if (value < 0 || value > trail.distance) {
        issues.push(`projected ${label} arc ${value} is outside ${row.newTrail} length ${trail.distance}`);
      }
    }
  }
  if (!Number.isInteger(qa) || !Number.isInteger(qb)) {
    issues.push('projection endpoints are not whole metres');
  }
  if (qa === qb) {
    issues.push('correspondence maps the interval to zero arc length');
  } else {
    const geometricallyReverse = qa > qb;
    const declaredReverse = row.direction === 'reverse';
    if (geometricallyReverse !== declaredReverse) {
      issues.push('declared direction is inverted relative to the mapped endpoints');
    }
  }
  return {
    old: [a, b],
    arc: { trail: row.newTrail, from: Math.min(qa, qb), to: Math.max(qa, qb) },
    rawLow: qa,
    rawHigh: qb,
    valid: issues.length === 0,
    issues,
  };
}

export interface ChainSegment {
  trail: string;
  travelFrom: string;
  travelTo: string;
  /** 该段在规范 from→to 弧坐标下，老里程区间对应的弧端点。 */
  arcOldStart: number;
  arcOldEnd: number;
  oldStartMile: number;
  oldEndMile: number;
  length: number;
  traversedReverse: boolean;
}

export interface ChainMapping {
  oldTrail: string;
  oldLength: number;
  originVertex: string;
  farVertex: string;
  chain: ChainSegment[];
  total: number;
}

function undirectedAdjacency(chart: Chart): Map<string, { trail: Trail; other: string }[]> {
  const adj = new Map(chart.vertices.map(v => [v.id, [] as { trail: Trail; other: string }[]]));
  for (const trail of chart.trails) {
    adj.get(trail.from)!.push({ trail, other: trail.to });
    adj.get(trail.to)!.push({ trail, other: trail.from });
  }
  return adj;
}

/**
 * 图版自带的地面真值：老长步道的两个端点若在新图中仍在，
 * 寻找总里程与老步道一致的简单链（拆出的两段+岔口），作为不依赖来件的对应骨架。
 */
export function deriveOldChain(
  oldChart: Chart,
  newChart: Chart,
  oldTrailId: string,
  originVertex?: string,
): ChainMapping | null {
  const oldTrail = oldChart.trails.find(t => t.id === oldTrailId);
  if (!oldTrail) {
    return null;
  }
  let zero = originVertex && (originVertex === oldTrail.from || originVertex === oldTrail.to)
    ? originVertex
    : oldTrail.from;
  const far = zero === oldTrail.from ? oldTrail.to : oldTrail.from;
  if (!newChart.vertices.some(v => v.id === zero) || !newChart.vertices.some(v => v.id === far)) {
    return null;
  }
  const adj = undirectedAdjacency(newChart);
  const candidates: { edges: Trail[]; total: number }[] = [];
  const maxPaths = 64;
  const dfs = (at: string, visited: Set<string>, edges: Trail[], total: number): void => {
    if (candidates.length >= maxPaths) {
      return;
    }
    if (at === far) {
      if (total === oldTrail.distance) {
        candidates.push({ edges: [...edges], total });
      }
      return;
    }
    for (const link of adj.get(at) ?? []) {
      if (visited.has(link.other)) {
        continue;
      }
      const nextTotal = total + link.trail.distance;
      if (nextTotal > oldTrail.distance) {
        continue;
      }
      visited.add(link.other);
      edges.push(link.trail);
      dfs(link.other, visited, edges, nextTotal);
      edges.pop();
      visited.delete(link.other);
    }
  };
  dfs(zero, new Set([zero]), [], 0);
  if (!candidates.length) {
    return null;
  }
  candidates.sort((a, b) => a.edges.length - b.edges.length ||
    a.edges.map(e => e.id).join('/').localeCompare(b.edges.map(e => e.id).join('/')));
  const chosen = candidates[0]!;
  const chain: ChainSegment[] = [];
  let mile = 0;
  let cursor = zero;
  for (const trail of chosen.edges) {
    const traversedReverse = trail.to === cursor;
    const travelTo = traversedReverse ? trail.from : trail.to;
    const arcOldStart = traversedReverse ? trail.distance : 0;
    const arcOldEnd = traversedReverse ? 0 : trail.distance;
    chain.push({
      trail: trail.id,
      travelFrom: cursor,
      travelTo,
      arcOldStart,
      arcOldEnd,
      oldStartMile: mile,
      oldEndMile: mile + trail.distance,
      length: trail.distance,
      traversedReverse,
    });
    mile += trail.distance;
    cursor = travelTo;
  }
  return { oldTrail: oldTrail.id, oldLength: oldTrail.distance, originVertex: zero, farVertex: far, chain, total: chosen.total };
}

/** 把老里程区间沿图版链切分到各新段弧长区间。 */
export function mapRangeThroughChain(chain: ChainMapping, start: number, until: number): ArcRange[] {
  const pieces: ArcRange[] = [];
  for (const segment of chain.chain) {
    const lo = Math.max(start, segment.oldStartMile);
    const hi = Math.min(until, segment.oldEndMile);
    if (lo >= hi) {
      continue;
    }
    const span = segment.oldEndMile - segment.oldStartMile;
    const q = (m: number): number => segment.arcOldStart + ((m - segment.oldStartMile) / span) *
      (segment.arcOldEnd - segment.arcOldStart);
    const qa = q(lo);
    const qb = q(hi);
    pieces.push({ trail: segment.trail, from: Math.min(qa, qb), to: Math.max(qa, qb) });
  }
  return pieces;
}

export interface BlockedSliceView {
  subId: string;
  parent: string;
  arcFrom: number;
  arcTo: number;
  reasons: string[];
  orders: string[];
}

export interface SideAccess {
  trail: string;
  side: string;
  sideLabel: string;
  reachable: boolean;
  distance: number | null;
  route: Route | null;
  blocked: BlockedSliceView[];
}

/** 逐侧回答“从哪一侧仍然能到岔口”：在精确限制后的细分图上求到岔口的路线。 */
export function junctionSides(
  net: RouteMap,
  meta: Map<string, SliceMeta>,
  chart: Chart,
  junctionId: string,
): SideAccess[] {
  const vertex = chart.vertices.find(v => v.id === junctionId);
  if (!vertex) {
    throw new MapFault('unknown', `junction ${junctionId} is outside this chart`);
  }
  const sides: SideAccess[] = [];
  for (const parent of chart.trails) {
    if (parent.from !== junctionId && parent.to !== junctionId) {
      continue;
    }
    const side = parent.from === junctionId ? parent.to : parent.from;
    const sideVertex = chart.vertices.find(v => v.id === side);
    const route = shortest(net, side, junctionId);
    const info = reachable(net, side);
    const blocked: BlockedSliceView[] = [];
    for (const frontier of info.frontier) {
      const slice = meta.get(frontier.trail);
      if (!slice || slice.parent !== parent.id) {
        continue;
      }
      blocked.push({
        subId: frontier.trail,
        parent: parent.id,
        arcFrom: slice.arcFrom,
        arcTo: slice.arcTo,
        reasons: frontier.reason.map(r => r.detail),
        orders: frontier.reason.flatMap(r => r.orders),
      });
    }
    blocked.sort((a, b) => a.arcFrom - b.arcFrom);
    sides.push({
      trail: parent.id,
      side,
      sideLabel: sideVertex?.label ?? side,
      reachable: route !== null,
      distance: route?.distance ?? null,
      route,
      blocked,
    });
  }
  sides.sort((a, b) => a.trail.localeCompare(b.trail));
  return sides;
}

/** 供巡检单合并同一原段上的细分跳。 */
export interface MergedSegment {
  trail: string;
  from: string;
  to: string;
  arcFrom: number;
  arcTo: number;
  distance: number;
  hops: number;
}

export function mergeRouteSegments(route: Route, meta: Map<string, SliceMeta>, chart: Chart): MergedSegment[] {
  const byId = new Map(chart.trails.map(t => [t.id, t]));
  const merged: MergedSegment[] = [];
  for (const step of route.steps) {
    const info = meta.get(step.trail);
    const parentId = info?.parent ?? step.trail;
    const arcFrom = info?.arcFrom ?? 0;
    const arcTo = info?.arcTo ?? byId.get(parentId)?.distance ?? step.distance;
    const last = merged[merged.length - 1];
    if (last && last.trail === parentId && last.to === step.from) {
      last.to = step.to;
      last.arcTo = arcTo;
      last.distance += step.distance;
      last.hops += 1;
    } else {
      merged.push({ trail: parentId, from: step.from, to: step.to, arcFrom, arcTo, distance: step.distance, hops: 1 });
    }
  }
  return merged;
}

export function orderToWorkOrder(order: LegacyOrder): State['orders'][number] {
  return {
    id: order.id,
    trail: order.trail,
    start: 0,
    until: MAX_TIME,
    action: order.action,
    width: order.width,
    note: order.note || 'legacy mileage order',
  };
}
