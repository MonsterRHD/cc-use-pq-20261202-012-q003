import { record, id, integer, text, choose, fail, canonical, digest } from '../contract.js';
import { missing } from '../persistence/database.js';
import * as schedule from '../registry/schedule.js';
import * as sources from '../registry/sources.js';
import { receipt } from '../ingest/wire.js';
import * as cwire from './wire.js';
import { resolveWinners, compareRefs } from './model.js';

const STATES = ['requested', 'approved', 'rejected'];

function caseRow(db, number) {
  return missing(db.prepare('SELECT * FROM corrections WHERE number=?').get(integer(number, '更正号', 1)),
    '没有对应更正办理');
}

function descriptor(row) {
  return { number: row.number, assignment: row.assignment, seq: row.seq, channel: row.channel,
    defect: row.defect, state: row.state, opened: row.opened, deadline: row.deadline,
    reviewed: row.reviewed, reason: row.reason };
}

function basisFor(db, assignment, seq, channel) {
  const packet = db.prepare(
    "SELECT checksum,envelope,state FROM packets WHERE assignment=? AND seq=?").get(assignment, seq);
  if (!packet || packet.state !== 'accepted') {
    fail('correction-basis', '该序号没有已连续确认的原始签章帧；缺帧应走原帧补送，不能办理观测项更正');
  }
  const old = JSON.parse(packet.envelope).value;
  const reading = old.readings.find(one => one.channel === channel);
  if (!reading) {
    return { defect: 'omitted', basis: { checksum: packet.checksum, stamp: old.stamp,
      amount: null, quality: null } };
  }
  if (reading.quality === 'uncertain') {
    return { defect: 'uncertain', basis: { checksum: packet.checksum, stamp: old.stamp,
      amount: reading.value, quality: 'uncertain' } };
  }
  fail('not-deficient', '该观测量已有有效读数，不能发起更正');
}

// 管理端：对确实存在缺项或异常质量的具体观测项发起更正办理。
export function open(db, at, raw, journal) {
  record(raw, ['assignment', 'seq', 'channel', 'reason']);
  const assignment = schedule.lookup(db, raw.assignment);
  const seq = integer(raw.seq, '帧序号', 1, assignment.expected);
  const channel = choose(raw.channel, schedule.CHANNELS, '观测量');
  if (!JSON.parse(assignment.channels).includes(channel)) fail('scope', '观测量不在该时段登记范围');
  const reason = text(raw.reason, '更正事由', 500);
  const active = db.prepare(`
    SELECT number FROM corrections WHERE assignment=? AND seq=? AND channel=?
      AND state IN ('requested','approved')
  `).get(assignment.code, seq, channel);
  if (active) fail('exists', '该观测项已有在办更正，一个更正只覆盖一项');
  const { defect, basis } = basisFor(db, assignment.code, seq, channel);
  const inserted = db.prepare(`
    INSERT INTO corrections(assignment,seq,channel,defect,basis,reason,opened,state)
      VALUES (?,?,?,?,?,?,?,'requested')
  `).run(assignment.code, seq, channel, defect, canonical(basis), reason, at);
  const number = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'correction-opened', assignment.code,
    { number, assignment: assignment.code, seq, channel, defect, basis });
  return { number, assignment: assignment.code, seq, channel, defect, state: 'requested', opened: at };
}

// 独立复核：只批准明确的一个观测项与补充期限，结论不可变。
export function review(db, at, raw, journal) {
  record(raw, ['number', 'decision', 'note'], ['deadline']);
  const row = caseRow(db, raw.number);
  const decision = choose(raw.decision, ['approve', 'reject'], '复核决定');
  const note = text(raw.note, '复核意见', 500);
  const deadline = raw.deadline === undefined ? null : integer(raw.deadline, '补充期限');
  const decidedState = decision === 'approve' ? 'approved' : 'rejected';
  if (row.state !== 'requested') {
    const same = row.state === decidedState && row.review_note === note &&
      (decision === 'reject' || row.deadline === deadline);
    if (same) return { number: row.number, changed: false, state: row.state };
    fail('closed', '更正复核结论已经确定，不可改写');
  }
  if (decision === 'approve' && deadline === null) fail('value', '批准更正必须给出补充期限');
  if (decision === 'approve') {
    db.prepare("UPDATE corrections SET state='approved',deadline=?,review_note=?,reviewed=? WHERE number=?")
      .run(deadline, note, at, row.number);
  } else {
    db.prepare("UPDATE corrections SET state='rejected',deadline=NULL,review_note=?,reviewed=? WHERE number=?")
      .run(note, at, row.number);
  }
  journal.append(db, at, 'correction-reviewed', row.assignment,
    { number: row.number, decision, deadline, note });
  return { number: row.number, changed: true, state: decision === 'approve' ? 'approved' : 'rejected',
    deadline: decision === 'approve' ? deadline : null };
}

export function list(db, raw) {
  record(raw, [], ['assignment', 'state', 'after', 'limit']);
  const after = raw.after === undefined ? 0 : integer(raw.after, '起点', 0);
  const limit = integer(raw.limit ?? 25, '页长', 1, 100);
  const assignment = raw.assignment === undefined ? null : id(raw.assignment);
  const state = raw.state === undefined ? null : choose(raw.state, STATES, '状态');
  const rows = db.prepare(`
    SELECT * FROM corrections WHERE number>?
      AND (? IS NULL OR assignment=?) AND (? IS NULL OR state=?)
    ORDER BY number LIMIT ?
  `).all(after, assignment, assignment, state, state, limit + 1);
  const items = rows.slice(0, limit).map(descriptor);
  return { items, next: rows.length > limit ? rows[limit - 1].number : null };
}

// 管理端查看完整办理事实：批准范围、领取、全部版本、真实收件回执与仲裁结果。
export function view(db, raw) {
  record(raw, ['number']);
  const row = caseRow(db, raw.number);
  const basis = JSON.parse(row.basis);
  const claimRows = db.prepare('SELECT source,epoch,at,payload,proof FROM correction_claims WHERE correction=?')
    .all(row.number)
    .map(one => ({ source: one.source, epoch: one.epoch, at: one.at,
      receipt: { value: JSON.parse(one.payload), proof: one.proof } }));
  const versionRows = db.prepare('SELECT * FROM correction_versions WHERE correction=? ORDER BY id')
    .all(row.number);
  const versions = versionRows.map((one, index) => {
    const signed = db.prepare('SELECT number,payload,proof,at FROM correction_receipts WHERE version_id=? ORDER BY number LIMIT 1')
      .get(one.id);
    return { id: one.id, version: index + 1, checksum: one.checksum, received: one.received,
      seq: one.seq, channel: one.channel, stamp: one.stamp, amount: one.amount,
      receiptNumber: signed?.number ?? null,
      receipt: signed ? { value: JSON.parse(signed.payload), proof: signed.proof } : null };
  });
  const receiptNumberByVersion = new Map();
  for (const one of versions) receiptNumberByVersion.set(one.id, one.receiptNumber);
  const [usable] = resolveWinners([row],
    new Map([[row.number, versionRows]]), receiptNumberByVersion);
  return {
    ...descriptor(row), basis,
    review: row.reviewed === null ? null : { decision: row.state === 'approved' ? 'approve' : 'reject',
      state: row.state, deadline: row.deadline, note: row.review_note, at: row.reviewed },
    claims: claimRows,
    versions,
    usable: usable ?? null,
    arbitration: { rule: 'latest-timely-receipt',
      explanation: '批准期限内通过核对的版本按真实收件次序取最后一个为可用；其余版本保留为取代证据' },
  };
}

// 采集端领取确认：HMAC 身份绑定，中心记录领取事实并签发可独立核验的领取回执。
export function claim(db, at, raw, journal) {
  const unverified = cwire.claimValue(raw.value);
  const assignment = schedule.lookup(db, unverified.assignment);
  if (unverified.source !== assignment.source || unverified.epoch !== assignment.epoch) {
    fail('scope', '领取确认的身份与时段不符');
  }
  const key = sources.material(db, assignment.source, assignment.epoch);
  cwire.authenticateClaim(key.secret, raw);
  const row = caseRow(db, unverified.correction);
  if (row.assignment !== assignment.code) fail('scope', '更正不属于该观测试段');
  if (row.state !== 'approved') fail('correction-state', '该更正尚未获准补充，不能领取');
  const existing = db.prepare('SELECT payload,proof FROM correction_claims WHERE correction=? AND source=? AND epoch=?')
    .get(row.number, assignment.source, assignment.epoch);
  if (existing) {
    return { value: JSON.parse(existing.payload), proof: existing.proof };
  }
  const value = { format: 1, kind: cwire.CLAIM_RECEIPT_KIND, correction: row.number,
    assignment: row.assignment, source: assignment.source, epoch: assignment.epoch,
    seq: row.seq, channel: row.channel, defect: row.defect, deadline: row.deadline,
    claimedAt: at, duplicate: false };
  const signed = receipt(journal.secret, value);
  db.prepare(`INSERT INTO correction_claims(correction,source,epoch,at,payload,proof)
    VALUES (?,?,?,?,?,?)`).run(row.number, assignment.source, assignment.epoch, at,
    canonical(signed.value), signed.proof);
  journal.append(db, at, 'correction-claimed', row.assignment,
    { number: row.number, source: assignment.source, epoch: assignment.epoch });
  return signed;
}

// 采集端查询本身份在该时段下已获准的更正范围（同样由中心签章，供本地核对）。
export function pull(db, at, raw, journal) {
  const unverified = cwire.pullValue(raw.value);
  const assignment = schedule.lookup(db, unverified.assignment);
  if (unverified.source !== assignment.source || unverified.epoch !== assignment.epoch) {
    fail('scope', '查询身份与时段不符');
  }
  const key = sources.material(db, assignment.source, assignment.epoch);
  cwire.authenticatePull(key.secret, raw);
  const rows = db.prepare(`
    SELECT c.number,c.seq,c.channel,c.defect,c.deadline,c.state,
      EXISTS(SELECT 1 FROM correction_claims q WHERE q.correction=c.number
        AND q.source=? AND q.epoch=?) AS claimed,
      (SELECT count(*) FROM correction_versions v WHERE v.correction=c.number) AS versions
    FROM corrections c WHERE c.assignment=? AND c.state='approved' ORDER BY c.number
  `).all(assignment.source, assignment.epoch, assignment.code);
  const value = { format: 1, kind: cwire.PULL_RECEIPT_KIND, at,
    identity: { source: assignment.source, epoch: assignment.epoch, assignment: assignment.code },
    grants: rows.map(one => ({ number: one.number, seq: one.seq, channel: one.channel,
      defect: one.defect, deadline: one.deadline, claimed: Boolean(one.claimed), versions: one.versions })) };
  return receipt(journal.secret, value);
}

function assertOldBinding(db, row, value) {
  const packet = db.prepare('SELECT * FROM packets WHERE assignment=? AND seq=?').get(row.assignment, value.seq);
  if (!packet || packet.state !== 'accepted') {
    fail('correction-basis', '对应原始签章帧不存在或未连续确认，不能提交更正');
  }
  if (packet.checksum !== value.oldChecksum) {
    fail('correction-basis', '更正引用的旧观测摘要与原始签章帧不符');
  }
  const old = JSON.parse(packet.envelope).value;
  if (old.stamp !== value.stamp) fail('correction-basis', '更正观测时刻必须与当时旧观测一致');
  const storedBasis = JSON.parse(row.basis);
  const reading = old.readings.find(one => one.channel === value.channel);
  if (row.defect === 'omitted') {
    if (reading) fail('correction-basis', '原帧中该观测量并不缺项');
  } else {
    if (!reading || reading.quality !== 'uncertain' || reading.value !== storedBasis.amount) {
      fail('correction-basis', '旧观测的不确定事实与更正办理依据不符');
    }
  }
}

// 采集端提交更正版本：所有批准范围、期限、旧观测绑定与签章校验都在这里强制。
export function receive(db, at, raw, journal) {
  const unverified = cwire.correctionValue(raw.value);
  const assignment = schedule.lookup(db, unverified.assignment);
  if (unverified.source !== assignment.source || unverified.epoch !== assignment.epoch) {
    fail('scope', '更正消息的身份与时段不符');
  }
  const key = sources.material(db, assignment.source, assignment.epoch);
  const { value, checksum } = cwire.authenticate(key.secret, raw);
  const row = caseRow(db, value.correction);
  if (row.assignment !== assignment.code || row.seq !== value.seq || row.channel !== value.channel) {
    fail('scope', '更正内容超出独立复核获准的具体观测项');
  }
  if (row.state !== 'approved') fail('correction-state', '该更正未经批准，读数不得进入报告');
  if (at > row.deadline) fail('correction-deadline', '已超过独立复核确定的补充期限');
  if (value.seq > assignment.expected ||
      value.stamp < assignment.starts || value.stamp >= assignment.ends || value.stamp > at) {
    fail('time_scope', '更正观测时刻超出已登记时段或接收时刻');
  }
  assertOldBinding(db, row, value);

  const prior = db.prepare('SELECT * FROM correction_versions WHERE checksum=?').get(checksum);
  if (prior) {
    // 完全相同的版本重送：幂等，不新增版本；另行签发带 duplicate 标记的中心回执。
    const ordinal = Number(db.prepare('SELECT count(*) AS n FROM correction_versions WHERE correction=? AND id<=?')
      .get(row.number, prior.id).n);
    return issueReceipt(db, at, journal, row, prior, ordinal, checksum, true);
  }

  const ordinal = Number(db.prepare('SELECT count(*) AS n FROM correction_versions WHERE correction=?')
    .get(row.number).n) + 1;
  const inserted = db.prepare(`
    INSERT INTO correction_versions(correction,checksum,payload,envelope,proof,received,
      seq,channel,stamp,amount) VALUES (?,?,?,?,?,?,?,?,?,?)
  `).run(row.number, checksum, canonical(value), canonical(raw), raw.proof, at,
    value.seq, value.channel, value.stamp, value.value);
  const versionId = Number(inserted.lastInsertRowid);
  journal.append(db, at, 'correction-received', row.assignment,
    { correction: row.number, versionId, version: ordinal, checksum, seq: value.seq,
      channel: value.channel, stamp: value.stamp, amount: value.value, received: at });
  const version = db.prepare('SELECT * FROM correction_versions WHERE id=?').get(versionId);
  return issueReceipt(db, at, journal, row, version, ordinal, checksum, false);
}

function issueReceipt(db, at, journal, row, version, ordinal, checksum, duplicate) {
  const receiptValue = { format: 1, kind: cwire.CORRECTION_RECEIPT_KIND, correction: row.number,
    versionId: version.id, version: ordinal, assignment: row.assignment, seq: version.seq,
    channel: version.channel, checksum, state: 'received', duplicate, at };
  const signed = receipt(journal.secret, receiptValue);
  const saved = db.prepare(`INSERT INTO correction_receipts(correction,version_id,checksum,payload,proof,at)
    VALUES (?,?,?,?,?,?)`).run(row.number, version.id, checksum, canonical(signed.value), signed.proof, at);
  const receiptNumber = Number(saved.lastInsertRowid);
  journal.append(db, at, 'correction-receipt-issued', row.assignment,
    { number: receiptNumber, correction: row.number, versionId: version.id, proofHash: digest(signed) });
  return signed;
}

// 报告结算使用：某时段当前全部获准更正的可用引用（按确定顺序）。
export function loadRefs(db, assignmentCode) {
  const cases = db.prepare("SELECT * FROM corrections WHERE assignment=? AND state='approved' ORDER BY number")
    .all(assignmentCode);
  if (!cases.length) return [];
  const versionsByCorrection = new Map();
  const receiptNumberByVersion = new Map();
  for (const c of cases) {
    const versions = db.prepare('SELECT * FROM correction_versions WHERE correction=? ORDER BY id').all(c.number);
    versionsByCorrection.set(c.number, versions);
    for (const v of versions) {
      const signed = db.prepare('SELECT number FROM correction_receipts WHERE version_id=? ORDER BY number LIMIT 1')
        .get(v.id);
      if (signed) receiptNumberByVersion.set(v.id, signed.number);
    }
  }
  return resolveWinners(cases, versionsByCorrection, receiptNumberByVersion);
}

export { compareRefs };
