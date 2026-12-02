import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { scenario, seal, publish, network } from './support.js';
import { digest } from '../src/contract.js';
import { verifyReceipt, receiptPublic } from '../src/ingest/wire.js';
import { verifyBundle } from '../src/reports/bundle.js';
import { CorrectionBox } from '../src/ingest/correctionBox.js';
import { envelope as correctionEnvelope } from '../src/corrections/wire.js';

function code(expected) {
  return error => error.code === expected;
}

const SCOPE = { plot: 'north', starts: 3000000, ends: 3000060 };
const DEADLINE = 3000999;

// 三帧齐备，第二帧 air-index 为不确定（soil 正常）——任务叙述的核心情形。
function uncertainScenario(t, expected = 3) {
  const f = scenario(t, expected);
  const a = f.frame(1);
  const b = f.frame(2, digest(a), { readings: [
    { channel: 'air-index', value: 242, quality: 'uncertain' },
    { channel: 'soil-index', value: 402, quality: 'ok' },
  ] });
  const c = f.frame(3, digest(b));
  for (const frame of [a, b, c]) f.center.submit(frame);
  seal(f);
  return { f, a, b, c };
}

function openAndApprove(f, target, deadline = DEADLINE) {
  const opened = f.apply('open-correction', {
    assignment: 'morning', seq: target.seq, channel: target.channel,
    reason: target.reason ?? '现场复核找到有效合成记录',
  });
  const reviewed = f.apply('review-correction', {
    number: opened.number, decision: 'approve', deadline,
    note: '独立复核：仅批准该具体观测项及补充期限',
  });
  return { opened, reviewed };
}

function correctionMessage(f, b, number, seq, channel, value, extra = {}) {
  const spec = { format: 1, kind: 'correction', source: 'station', epoch: 1,
    assignment: 'morning', correction: number, seq, channel, stamp: b.value.stamp,
    value, quality: 'ok', oldChecksum: digest(b), ...extra };
  return correctionEnvelope(f.keys.station, spec);
}

test('更正-批准-领取-版本仲裁-重新结算端到端接起来', async t => {
  const { f, b } = uncertainScenario(t);
  const pub = f.apply('receipt-key').publicKey;

  const blocked = f.apply('preview', SCOPE);
  assert.equal(blocked.summary.state, 'incomplete');
  assert.ok(blocked.summary.assignments[0].reasons.includes('unusable-air-index'));
  assert.throws(() => publish(f, SCOPE), code('coverage'));

  const { opened } = openAndApprove(f, { seq: 2, channel: 'air-index' });
  assert.equal(opened.number, 1);
  assert.equal(opened.defect, 'uncertain');
  assert.throws(() => f.apply('open-correction',
    { assignment: 'morning', seq: 2, channel: 'air-index', reason: '重复发起' }), code('exists'));

  const { port } = await network(f, t);
  const box = new CorrectionBox(join(f.folder, 'corrector'), {
    source: 'station', epoch: 1, assignment: 'morning',
    material: f.keys.station, receiptMaterial: pub,
  });
  const beforeClaim = await box.pull(port);
  assert.equal(beforeClaim.grants.length, 1);
  assert.equal(beforeClaim.grants[0].claimed, false);
  const claim = await box.claim(port, 1);
  assert.equal(claim.kind, 'correction-claim-receipt');
  assert.equal(claim.correction, 1);
  assert.equal(claim.seq, 2);
  assert.equal(claim.channel, 'air-index');
  assert.equal(claim.deadline, DEADLINE);
  const afterClaim = await box.pull(port);
  assert.equal(afterClaim.grants[0].claimed, true);

  box.appendFromFrame(b, { correction: 1, seq: 2, channel: 'air-index', value: 262 });
  const first = await box.transmit(port);
  assert.deepEqual(first.delivered.map(one => [one.correction, one.version, one.state]), [[1, 1, 'received']]);
  box.appendFromFrame(b, { correction: 1, seq: 2, channel: 'air-index', value: 265 });
  const second = await box.transmit(port);
  assert.deepEqual(second.delivered.map(one => [one.version, one.state]), [[2, 'received']]);
  assert.equal((await box.audit()).ok, true);
  assert.equal(statSync(join(box.folder, box.receiptFileName(1, 2))).mode & 0o777, 0o600);

  const view = f.apply('correction', { number: 1 });
  assert.equal(view.state, 'approved');
  assert.equal(view.claims.length, 1);
  assert.equal(view.versions.length, 2);
  assert.equal(view.usable.amount, 265);
  assert.equal(view.usable.version, 2);
  assert.equal(view.usable.checksum, view.versions[1].checksum);
  assert.equal(view.arbitration.rule, 'latest-timely-receipt');
  assert.ok(verifyReceipt(pub, view.versions[1].receipt));

  const ready = f.apply('preview', SCOPE);
  assert.equal(ready.summary.state, 'complete');
  const air = ready.summary.metrics.find(one => one.channel === 'air-index');
  assert.deepEqual(air.value, { count: 3, min: 201, max: 265, sum: 669 });
  const airChannel = ready.summary.assignments[0].channels.find(one => one.channel === 'air-index');
  assert.equal(airChannel.valid, 3);
  assert.equal(airChannel.uncertain, 0);
  assert.deepEqual(airChannel.corrected.map(one => [one.seq, one.amount, one.number]), [[2, 265, 1]]);
  assert.equal(ready.summary.corrections.length, 1);
  assert.equal(ready.summary.corrections[0].receiptNumber, view.versions[1].receiptNumber);

  const report = publish(f, SCOPE);
  assert.equal(report.revision, 1);
  const replayed = f.apply('historical-report', { report: report.number });
  assert.equal(replayed.valid, true);
  assert.equal(replayed.corrections, 1);
  const proof = f.apply('report-proof', { report: report.number });
  assert.equal(f.apply('verify-report', proof).valid, true);

  const bundle = f.apply('report-bundle', { report: report.number });
  const verified = verifyBundle(pub, bundle);
  assert.equal(verified.valid, true);
  assert.equal(verified.independentReceiptCount, 3);
  assert.equal(verified.independentCorrectionReceiptCount, 1);

  // 原始物化观测与旧签章帧原样保留，旧回执只证明旧帧当时被接收。
  const series = f.apply('observations', { assignment: 'morning', channel: 'air-index' });
  const row2 = series.items.find(item => item.seq === 2).readings[0];
  assert.deepEqual([row2.amount, row2.quality], [242, 'uncertain']);
  // 质量看板仍还原原来的不确定；更正只在结算层叠加，不改写物化事实。
  const quality = f.apply('quality', { assignment: 'morning', onlyProblems: true });
  assert.equal(quality.items.length, 1);
  assert.equal(quality.items[0].seq, 2);
  assert.equal(quality.items[0].channels.find(one => one.channel === 'air-index').status, 'uncertain');
  const overview = f.apply('quality-overview', { assignment: 'morning' });
  assert.deepEqual(overview.channels.find(row => row.channel === 'air-index'),
    { channel: 'air-index', expected: 3, usable: 2, uncertain: 1, omitted: 0, notAccepted: 0 });
  const oldReceipt = f.center.submit(b);
  assert.equal(oldReceipt.value.state, 'accepted');
  assert.equal(oldReceipt.value.checksum, digest(b));
  assert.equal(Object.hasOwn(oldReceipt.value, 'correction'), false);
  assert.equal(f.apply('verify-receipt', oldReceipt).valid, true);

  const audit = f.apply('inspect');
  assert.equal(audit.ok, true, JSON.stringify(audit.findings));
  assert.deepEqual([audit.counts.corrections, audit.counts.correction_versions,
    audit.counts.correction_receipts, audit.counts.correction_claims], [1, 2, 2, 1]);
});

test('更正范围、期限、旧观测绑定与批准状态全部强制', t => {
  const f = scenario(t, 3);
  const a = f.frame(1);
  const b = f.frame(2, digest(a), { readings: [
    { channel: 'air-index', value: 242, quality: 'uncertain' },
  ] });
  const c = f.frame(3, digest(b));
  for (const frame of [a, b]) f.center.submit(frame);
  seal(f);

  assert.throws(() => f.apply('open-correction',
    { assignment: 'morning', seq: 1, channel: 'air-index', reason: '有效项也申请' }), code('not-deficient'));
  assert.throws(() => f.apply('open-correction',
    { assignment: 'morning', seq: 2, channel: 'water-index', reason: '渠道非法' }), code('value'));

  const opened = f.apply('open-correction',
    { assignment: 'morning', seq: 2, channel: 'air-index', reason: '复核找到记录' });
  assert.throws(() => f.apply('review-correction',
    { number: opened.number, decision: 'approve', note: '缺期限' }), code('value'));
  f.apply('review-correction',
    { number: opened.number, decision: 'approve', deadline: 3000190, note: '批准短期限' });
  assert.throws(() => f.apply('review-correction',
    { number: opened.number, decision: 'approve', deadline: 3000190, note: '改写意见' }), code('closed'));
  const same = f.apply('review-correction',
    { number: opened.number, decision: 'approve', deadline: 3000190, note: '批准短期限' });
  assert.equal(same.changed, false);

  const valid = correctionMessage(f, b, opened.number, 2, 'air-index', 260);
  assert.equal(f.center.submit(valid).value.state, 'received');

  const unknown = correctionMessage(f, b, 999, 2, 'air-index', 260);
  assert.throws(() => f.center.submit(unknown), code('unknown'));

  const wrongItem = correctionMessage(f, b, opened.number, 2, 'soil-index', 460);
  assert.throws(() => f.center.submit(wrongItem), code('scope'));

  const wrongOld = correctionMessage(f, b, opened.number, 2, 'air-index', 260,
    { oldChecksum: 'a'.repeat(64) });
  assert.throws(() => f.center.submit(wrongOld), code('correction-basis'));

  const tampered = structuredClone(valid);
  tampered.value.value = 999;
  assert.throws(() => f.center.submit(tampered), code('authentication'));

  // 被拒绝的更正项不能提交。
  const omitted = f.apply('open-correction',
    { assignment: 'morning', seq: 2, channel: 'soil-index', reason: '误报缺项' });
  f.apply('review-correction', { number: omitted.number, decision: 'reject', note: '复核不认可' });
  const rejected = correctionMessage(f, b, omitted.number, 2, 'soil-index', 460);
  assert.throws(() => f.center.submit(rejected), code('correction-state'));

  // 超过批准期限的迟交版本按批准事实拒绝，且不产生可用版本。
  f.at = 3000200; // 超过期限 3000190
  const late = correctionMessage(f, b, opened.number, 2, 'air-index', 261);
  assert.throws(() => f.center.submit(late), code('correction-deadline'));

  // 时段封闭后，与更正无关的新帧仍按原接收权限拒绝，原始链不被替换。
  assert.throws(() => f.center.submit(c), code('intake_closed'));
  const lane = f.apply('lane', { assignment: 'morning' });
  assert.equal(lane.status, 'sealed');
  assert.equal(lane.high, 2);
  assert.equal(lane.head, digest(b));
  assert.deepEqual(lane.missing, [3]);
  assert.equal(f.apply('inspect').ok, true);
  const view = f.apply('correction', { number: opened.number });
  assert.equal(view.versions.length, 1);
  assert.equal(view.usable.amount, 260);
});

test('两个不同版本按真实收件次序仲裁，报告修订与历史分别还原各版本', t => {
  const { f, b } = uncertainScenario(t);
  const pub = f.apply('receipt-key').publicKey;
  openAndApprove(f, { seq: 2, channel: 'air-index' }, 3000999);

  const v1 = correctionMessage(f, b, 1, 2, 'air-index', 262);
  const r1 = f.center.submit(v1);
  assert.equal(r1.value.version, 1);
  const preview1 = f.apply('preview', SCOPE);
  assert.equal(preview1.summary.state, 'complete');
  const report1 = publish(f, SCOPE);
  assert.equal(report1.revision, 1);
  const hist1 = f.apply('historical-report', { report: report1.number });
  assert.equal(hist1.valid, true);
  assert.equal(hist1.checksum, report1.checksum);

  const v2 = correctionMessage(f, b, 1, 2, 'air-index', 265);
  const r2 = f.center.submit(v2);
  assert.equal(r2.value.version, 2);
  // 重送完全相同的版本是幂等回执，不产生新版本行；中心另签带 duplicate 的回执。
  const retry = f.center.submit(v1);
  assert.equal(retry.value.duplicate, true);
  assert.equal(retry.value.checksum, r1.value.checksum);
  assert.ok(verifyReceipt(pub, retry));

  const preview2 = f.apply('preview', SCOPE);
  assert.notEqual(preview2.checksum, preview1.checksum);
  const report2 = publish(f, SCOPE, report1.number);
  assert.equal(report2.revision, 2);
  assert.equal(report2.prior, report1.number);
  assert.equal(f.apply('report', { report: report1.number }).status, 'superseded');

  const hist1Again = f.apply('historical-report', { report: report1.number });
  assert.equal(hist1Again.valid, true);
  assert.equal(hist1Again.checksum, report1.checksum);
  const hist2 = f.apply('historical-report', { report: report2.number });
  assert.equal(hist2.valid, true);
  assert.equal(hist2.checksum, report2.checksum);

  const diff = f.apply('compare-reports', { left: report1.number, right: report2.number });
  assert.equal(diff.assignments[0].kind, 'changed');
  const airDiff = diff.metrics.find(one => one.channel === 'air-index');
  assert.deepEqual([airDiff.before.sum, airDiff.after.sum], [666, 669]);

  const bundle1 = verifyBundle(pub, f.apply('report-bundle', { report: report1.number }));
  const bundle2 = verifyBundle(pub, f.apply('report-bundle', { report: report2.number }));
  assert.equal(bundle1.valid, true);
  assert.equal(bundle2.valid, true);
  const rawBundle1 = f.apply('report-bundle', { report: report1.number });
  assert.equal(rawBundle1.value.corrections[0].amount, 262);
  const rawBundle2 = f.apply('report-bundle', { report: report2.number });
  assert.equal(rawBundle2.value.corrections[0].amount, 265);
  assert.equal(verifyReceipt(pub, rawBundle1.value.corrections[0].receipt), true);
  assert.equal(f.apply('correction', { number: 1 }).versions.length, 2);
  assert.equal(f.apply('inspect').ok, true);
});

test('一项更正只覆盖一项；先补一项仍会发现其他缺项，齐备后才出报告', t => {
  const f = scenario(t, 2);
  const a = f.frame(1);
  const b = f.frame(2, digest(a), { readings: [
    { channel: 'air-index', value: 242, quality: 'uncertain' },
  ] });
  f.center.submit(a);
  f.center.submit(b);
  seal(f);

  const c1 = f.apply('open-correction',
    { assignment: 'morning', seq: 2, channel: 'air-index', reason: '空气记录复核' });
  f.apply('review-correction', { number: c1.number, decision: 'approve', deadline: DEADLINE, note: '同意' });
  f.center.submit(correctionMessage(f, b, c1.number, 2, 'air-index', 260));

  const partial = f.apply('preview', SCOPE);
  assert.equal(partial.summary.state, 'incomplete');
  const morning = partial.summary.assignments[0];
  assert.ok(!morning.reasons.includes('unusable-air-index'));
  assert.ok(morning.reasons.includes('unusable-soil-index'));
  assert.throws(() => publish(f, SCOPE), code('coverage'));

  const c2 = f.apply('open-correction',
    { assignment: 'morning', seq: 2, channel: 'soil-index', reason: '土壤缺项补录' });
  assert.equal(c2.defect, 'omitted');
  f.apply('review-correction', { number: c2.number, decision: 'approve', deadline: DEADLINE, note: '同意补录' });
  f.center.submit(correctionMessage(f, b, c2.number, 2, 'soil-index', 460));

  const ready = f.apply('preview', SCOPE);
  assert.equal(ready.summary.state, 'complete');
  assert.deepEqual(ready.summary.corrections.map(one => [one.number, one.channel]),
    [[1, 'air-index'], [2, 'soil-index']]);
  const air = ready.summary.metrics.find(one => one.channel === 'air-index').value;
  const soil = ready.summary.metrics.find(one => one.channel === 'soil-index').value;
  assert.deepEqual([air.count, air.sum], [2, 201 + 260]);
  assert.deepEqual([soil.count, soil.sum], [2, 401 + 460]);

  const report = publish(f, SCOPE);
  const bundle = verifyBundle(f.apply('receipt-key').publicKey,
    f.apply('report-bundle', { report: report.number }));
  assert.equal(bundle.independentCorrectionReceiptCount, 2);
  assert.equal(f.apply('inspect').ok, true);
});

test('篡改更正版本事实会被独立核查发现，历史重放仍还原报告', t => {
  const { f, b } = uncertainScenario(t);
  openAndApprove(f, { seq: 2, channel: 'air-index' });
  f.center.submit(correctionMessage(f, b, 1, 2, 'air-index', 265));
  const report = publish(f, SCOPE);
  assert.equal(f.apply('inspect').ok, true);

  f.center.store.transaction(db => {
    db.prepare('UPDATE correction_versions SET amount=999 WHERE correction=1').run();
  });
  const audit = f.apply('inspect');
  assert.equal(audit.ok, false);
  assert.ok(audit.findings.some(item => item.group === 'correction-version' && item.reason === 'received-event'),
    JSON.stringify(audit.findings));
  assert.equal(f.apply('historical-report', { report: report.number }).valid, true);
});

test('采集端从本地旧帧目录构造更正，错误回执公钥不能核对中心回执', async t => {
  const f = scenario(t, 2);
  const sender = f.outbox('outbox');
  sender.append(f.at, [
    { channel: 'air-index', value: 201, quality: 'ok' },
    { channel: 'soil-index', value: 401, quality: 'ok' },
  ]);
  sender.append(f.at, [
    { channel: 'air-index', value: 242, quality: 'uncertain' },
  ]);
  const { port } = await network(f, t);
  const frames = await sender.transmit(port);
  assert.deepEqual(frames.waiting, []);
  seal(f);

  const opened = f.apply('open-correction',
    { assignment: 'morning', seq: 2, channel: 'air-index', reason: '现场有效合成记录' });
  f.apply('review-correction',
    { number: opened.number, decision: 'approve', deadline: DEADLINE, note: '批准补正' });
  const pub = f.apply('receipt-key').publicKey;

  const box = new CorrectionBox(join(f.folder, 'corrector'), {
    source: 'station', epoch: 1, assignment: 'morning',
    material: f.keys.station, receiptMaterial: pub,
  }, sender.folder);
  const spec = box.append({ correction: opened.number, seq: 2, channel: 'air-index', value: 260 });
  assert.equal(spec.version, 1);
  await box.claim(port, opened.number);
  const sent = await box.transmit(port);
  assert.equal(sent.delivered[0].state, 'received');
  assert.equal((await box.audit()).ok, true);
  const view = f.apply('correction', { number: opened.number });
  assert.equal(view.usable.amount, 260);

  const foreignKey = receiptPublic(randomBytes(32));
  const rogue = new CorrectionBox(join(f.folder, 'rogue'), {
    source: 'station', epoch: 1, assignment: 'morning',
    material: f.keys.station, receiptMaterial: foreignKey,
  });
  await assert.rejects(() => rogue.claim(port, opened.number), code('receipt'));
});

test('办理动作别名与主动作等价并可完成结算', t => {
  const { f, b } = uncertainScenario(t);
  const created = f.apply('create-correction',
    { assignment: 'morning', seq: 2, channel: 'air-index', reason: '别名发起更正' });
  assert.equal(created.number, 1);
  const approved = f.apply('approve-correction',
    { number: 1, deadline: DEADLINE, note: '别名复核批准' });
  assert.equal(approved.state, 'approved');
  const listed = f.apply('correction-list', { assignment: 'morning' });
  assert.equal(listed.items.length, 1);
  const viewed = f.apply('correction-view', { number: 1 });
  assert.equal(viewed.state, 'approved');
  f.center.submit(correctionMessage(f, b, 1, 2, 'air-index', 270));
  const ready = f.apply('preview', SCOPE);
  assert.equal(ready.summary.state, 'complete');
  assert.equal(ready.summary.corrections[0].amount, 270);
  const report = publish(f, SCOPE);
  assert.equal(report.revision, 1);
  assert.equal(f.apply('inspect').ok, true);
});
