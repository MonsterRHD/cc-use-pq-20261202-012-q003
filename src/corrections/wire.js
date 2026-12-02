import { record, integer, id, hashValue, choose, fail, sign, matches, secret, digest } from '../contract.js';
import { CHANNELS } from '../registry/schedule.js';

export const CORRECTION_KIND = 'correction';
export const CLAIM_KIND = 'correction-claim';
export const PULL_KIND = 'correction-pull';
export const CORRECTION_RECEIPT_KIND = 'correction-receipt';
export const CLAIM_RECEIPT_KIND = 'correction-claim-receipt';
export const PULL_RECEIPT_KIND = 'correction-pull-receipt';

export const CORRECTION_CONTEXT = 'correction';
export const CLAIM_CONTEXT = 'correction-claim';
export const PULL_CONTEXT = 'correction-pull';

export function correctionValue(raw) {
  record(raw, ['format', 'kind', 'source', 'epoch', 'assignment', 'correction',
    'seq', 'channel', 'stamp', 'value', 'quality', 'oldChecksum']);
  integer(raw.format, '格式', 1, 1);
  if (raw.kind !== CORRECTION_KIND) fail('shape', '更正消息类型不符');
  const source = id(raw.source, '采集端');
  const epoch = integer(raw.epoch, '代次', 1);
  const assignment = id(raw.assignment, '观测试段');
  const correction = integer(raw.correction, '更正号', 1);
  const seq = integer(raw.seq, '帧序号', 1, 180);
  const channel = choose(raw.channel, CHANNELS, '观测量');
  const stamp = integer(raw.stamp, '观测时刻');
  const value = integer(raw.value, '更正读数', 0, 1000);
  if (raw.quality !== 'ok') fail('value', '补充记录必须为有效质量');
  const oldChecksum = hashValue(raw.oldChecksum);
  return { format: 1, kind: CORRECTION_KIND, source, epoch, assignment, correction,
    seq, channel, stamp, value, quality: 'ok', oldChecksum };
}

export function claimValue(raw) {
  record(raw, ['format', 'kind', 'source', 'epoch', 'assignment', 'correction']);
  integer(raw.format, '格式', 1, 1);
  if (raw.kind !== CLAIM_KIND) fail('shape', '领取确认类型不符');
  return { format: 1, kind: CLAIM_KIND, source: id(raw.source, '采集端'),
    epoch: integer(raw.epoch, '代次', 1), assignment: id(raw.assignment, '观测试段'),
    correction: integer(raw.correction, '更正号', 1) };
}

export function envelope(key, value) {
  const checked = correctionValue(value);
  return { value: checked, proof: sign(secret(key), CORRECTION_CONTEXT, checked) };
}

export function claimEnvelope(key, value) {
  const checked = claimValue(value);
  return { value: checked, proof: sign(secret(key), CLAIM_CONTEXT, checked) };
}

export function authenticate(key, raw) {
  record(raw, ['value', 'proof']);
  const value = correctionValue(raw.value);
  if (!matches(sign(secret(key), CORRECTION_CONTEXT, value), raw.proof)) {
    fail('authentication', '更正消息无法核对');
  }
  return { value, checksum: digest(raw) };
}

export function authenticateClaim(key, raw) {
  record(raw, ['value', 'proof']);
  const value = claimValue(raw.value);
  if (!matches(sign(secret(key), CLAIM_CONTEXT, value), raw.proof)) {
    fail('authentication', '领取确认无法核对');
  }
  return { value, checksum: digest(raw) };
}

export function pullValue(raw) {
  record(raw, ['format', 'kind', 'source', 'epoch', 'assignment']);
  integer(raw.format, '格式', 1, 1);
  if (raw.kind !== PULL_KIND) fail('shape', '获准范围查询类型不符');
  return { format: 1, kind: PULL_KIND, source: id(raw.source, '采集端'),
    epoch: integer(raw.epoch, '代次', 1), assignment: id(raw.assignment, '观测试段') };
}

export function pullEnvelope(key, value) {
  const checked = pullValue(value);
  return { value: checked, proof: sign(secret(key), PULL_CONTEXT, checked) };
}

export function authenticatePull(key, raw) {
  record(raw, ['value', 'proof']);
  const value = pullValue(raw.value);
  if (!matches(sign(secret(key), PULL_CONTEXT, value), raw.proof)) {
    fail('authentication', '获准范围查询无法核对');
  }
  return { value, checksum: digest(raw) };
}
