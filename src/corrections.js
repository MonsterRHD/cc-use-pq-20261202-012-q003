// 更正办理工作流的统一入口：管理端办理、独立复核、领取、版本接收与结算投影。
// 具体实现位于 ./corrections/ 目录；本桶文件同时提供与办理动作对应的 camelCase 别名。
export {
  open,
  review,
  list,
  view,
  claim,
  pull,
  receive,
  loadRefs,
} from './corrections/service.js';

export {
  CORRECTION_KIND,
  CLAIM_KIND,
  PULL_KIND,
  CORRECTION_RECEIPT_KIND,
  CLAIM_RECEIPT_KIND,
  PULL_RECEIPT_KIND,
  correctionValue,
  claimValue,
  pullValue,
  envelope,
  claimEnvelope,
  pullEnvelope,
  authenticate,
  authenticateClaim,
  authenticatePull,
} from './corrections/wire.js';

export {
  resolveWinners,
  foldCorrectionRefs,
  compareRefs,
  refFromWinner,
  itemKey,
} from './corrections/model.js';

export { auditCorrections, reportCorrectionFindings } from './corrections/integrity.js';
export { CorrectionBox } from './ingest/correctionBox.js';

import * as service from './corrections/service.js';

export const openCorrection = service.open;
export const reviewCorrection = service.review;
export const listCorrections = service.list;
export const getCorrection = service.view;
export const claimCorrection = service.claim;
export const pullCorrections = service.pull;
export const receiveCorrection = service.receive;
export const correctionRefs = service.loadRefs;
