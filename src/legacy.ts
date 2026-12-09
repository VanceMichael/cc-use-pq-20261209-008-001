/**
 * 老里程工单 → 新版拆段图的对应核查子系统入口。
 * 业务实现见 ./format/legacy.js（档格式）、./network/linear.js（里程投影与细分）、
 * ./desk/legacy.js（冲突裁决、核查报告与巡检单）。
 */
export * from './format/legacy.js';
export * from './network/linear.js';
export {
  analyzeLegacy,
  remapLegacy,
  buildInspectionSheet,
  legacySheet,
  locateOldMileage,
} from './desk/legacy.js';
export type {
  AnalyzeLegacyInput,
  AnalysisResult,
  RemapReport,
  OrderTriage,
  MappedPiece,
  ClaimView,
  UnresolvedCell,
  EvidenceView,
  InspectionSheet,
  SheetSegmentView,
  MileageRow,
  JunctionReport,
  RemapSummary,
  EvidenceInput,
  MapsInput,
  UnresolvedReason,
} from './desk/legacy.js';
