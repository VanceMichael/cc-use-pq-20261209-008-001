import { encodeChart, type Chart } from '../src/format/trails.js';
import { encodeCorrespondence, encodeLegacyWorks, type Correspondence, type LegacyWorks } from '../src/format/legacy.js';
import type { Profile } from '../src/network/plan.js';

/**
 * pq-20261209-008-001 合成情景：
 * 老图版里一条长步道 riverside（西起点门→东终点门，1000m，里程自 west-gate 起算）；
 * 新图版在岔口 fork 把它拆成 rs-west(500m) 与 rs-east(500m) 两段，
 * 岔口另接一条仍然开放的旁路 bypass（north-gate↔fork，300m）。
 * 老工单 wo-cross-01 登记 360–640m，跨越 500m 拆开界线。
 * 现场两份对应资料 survey-correct 与 survey-shifted 互相矛盾。
 */

export const legacyProfile: Profile = {
  name: 'patrol',
  minWidth: 150,
  maxIncline: 45,
  surfaces: ['paved', 'gravel', 'boardwalk'],
  bridge: true,
};

export const legacyOldChart: Chart = {
  edition: 'riverside-old',
  vertices: [
    { id: 'west-gate', label: '西起点门', x: 0, y: 0, kind: 'gate' },
    { id: 'east-gate', label: '东终点门', x: 1000, y: 0, kind: 'gate' },
  ],
  trails: [
    {
      id: 'riverside', from: 'west-gate', to: 'east-gate', distance: 1000,
      width: 225, incline: 10, surface: 'paved', setting: 'dry', oneway: false,
    },
  ],
};

export const legacyNewChart: Chart = {
  edition: 'riverside-new',
  vertices: [
    { id: 'west-gate', label: '西起点门', x: 0, y: 0, kind: 'gate' },
    { id: 'fork', label: '河岔口', x: 500, y: 0, kind: 'junction' },
    { id: 'east-gate', label: '东终点门', x: 1000, y: 0, kind: 'gate' },
    { id: 'north-gate', label: '北旁路门', x: 500, y: 260, kind: 'gate' },
  ],
  trails: [
    {
      id: 'rs-west', from: 'west-gate', to: 'fork', distance: 500,
      width: 225, incline: 10, surface: 'paved', setting: 'dry', oneway: false,
    },
    {
      id: 'rs-east', from: 'fork', to: 'east-gate', distance: 500,
      width: 225, incline: 10, surface: 'paved', setting: 'dry', oneway: false,
    },
    {
      id: 'bypass', from: 'north-gate', to: 'fork', distance: 300,
      width: 200, incline: 5, surface: 'paved', setting: 'dry', oneway: false,
    },
  ],
};

export const legacyOrders: LegacyWorks = {
  edition: 'riverside-old',
  name: 'maintenance-archive',
  orders: [
    {
      id: 'wo-cross-01', trail: 'riverside', origin: 'west-gate', direction: 'forward',
      start: 360, until: 640, action: 'close', width: 0,
      note: '跨拆分段老工单：360-640m 养护封闭',
    },
  ],
};

/** 与两图图版几何一致的来件：拆开界线恰在老里程 500m（=岔口）。 */
export const mapCorrect: Correspondence = {
  edition: 'riverside-new',
  name: 'survey-correct',
  rows: [
    {
      id: 'ca-1', oldTrail: 'riverside', oldStart: 0, oldUntil: 500,
      newTrail: 'rs-west', newStart: 0, newUntil: 500, direction: 'same',
      note: '西段对应老里程 0-500m',
    },
    {
      id: 'ca-2', oldTrail: 'riverside', oldStart: 500, oldUntil: 1000,
      newTrail: 'rs-east', newStart: 0, newUntil: 500, direction: 'same',
      note: '东段自岔口起算对应老里程 500-1000m',
    },
  ],
};

/** 互相矛盾的来件：把界线错记到 520m，且东段锚点少 20m。 */
export const mapShifted: Correspondence = {
  edition: 'riverside-new',
  name: 'survey-shifted',
  rows: [
    {
      id: 'cb-1', oldTrail: 'riverside', oldStart: 0, oldUntil: 520,
      newTrail: 'rs-west', newStart: 0, newUntil: 520, direction: 'same',
      note: '误把拆开界线记在 520m',
    },
    {
      id: 'cb-2', oldTrail: 'riverside', oldStart: 520, oldUntil: 1000,
      newTrail: 'rs-east', newStart: 0, newUntil: 480, direction: 'same',
      note: '东段长度锚点少记 20m',
    },
  ],
};

/** 对应缺失情景：资料只覆盖到老里程 800m。 */
export const mapPartial: Correspondence = {
  edition: 'riverside-new',
  name: 'survey-partial',
  rows: [
    {
      id: 'cp-1', oldTrail: 'riverside', oldStart: 0, oldUntil: 500,
      newTrail: 'rs-west', newStart: 0, newUntil: 500, direction: 'same', note: '',
    },
    {
      id: 'cp-2', oldTrail: 'riverside', oldStart: 500, oldUntil: 800,
      newTrail: 'rs-east', newStart: 0, newUntil: 300, direction: 'same', note: '只登记到 800m',
    },
  ],
};

export const tailOrders: LegacyWorks = {
  edition: 'riverside-old',
  name: 'tail-archive',
  orders: [
    {
      id: 'wo-tail-02', trail: 'riverside', origin: 'west-gate', direction: 'forward',
      start: 800, until: 900, action: 'narrow', width: 120,
      note: '末段窄化工单，对应资料缺失',
    },
  ],
};

/** 方向颠倒情景：声明反向，端点次序却仍是正向，映射自相矛盾。 */
export const mapReversed: Correspondence = {
  edition: 'riverside-new',
  name: 'survey-reversed',
  rows: [
    {
      id: 'cr-1', oldTrail: 'riverside', oldStart: 360, oldUntil: 640,
      newTrail: 'rs-east', newStart: 360, newUntil: 500, direction: 'reverse',
      note: '声明反向但端点按正向排列，方向颠倒',
    },
  ],
};

export const oldChartFile = (): Buffer => encodeChart(legacyOldChart);
export const newChartFile = (): Buffer => encodeChart(legacyNewChart);
export const legacyFile = (): Buffer => encodeLegacyWorks(legacyOrders);
export const tailLegacyFile = (): Buffer => encodeLegacyWorks(tailOrders);
export const mapCorrectFile = (): Buffer => encodeCorrespondence(mapCorrect);
export const mapShiftedFile = (): Buffer => encodeCorrespondence(mapShifted);
export const mapPartialFile = (): Buffer => encodeCorrespondence(mapPartial);
export const mapReversedFile = (): Buffer => encodeCorrespondence(mapReversed);
