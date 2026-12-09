/**
 * 图段对应核查入口（与 ./legacy.js 同一实现的别名路径）。
 * 老里程工单、两份矛盾对应资料的裁决与巡检单都从这里导出。
 */
export * from './legacy.js';
export {
  analyzeLegacy,
  remapLegacy,
  remap,
  correspond,
  correspondenceReport,
  triageLegacy,
  reconcileLegacy,
  buildInspectionSheet,
  buildLegacySheet,
  patrolSheet,
  inspectLegacySheet,
  legacySheet,
  locateOldMileage,
} from './legacy.js';
