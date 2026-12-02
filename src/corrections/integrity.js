import { canonical, digest } from '../contract.js';
import { receiptPublic, verifyReceipt } from '../ingest/wire.js';
import { foldCorrectionRefs } from './model.js';
import * as cwire from './wire.js';

function issue(group, code, reason) {
  return { group, code, reason };
}

function eventOne(eventsBySubject, subject, kind, predicate = () => true) {
  const list = eventsBySubject.get(subject) ?? [];
  const matches = list.filter(entry => entry.kind === kind && predicate(entry.details));
  return matches.length === 1 ? matches[0] : null;
}

// 更正办理、领取、版本与回执必须与哈希账本逐事实对应，且签章可独立核对。
export function auditCorrections(db, events, journal) {
  const findings = [];
  const pub = receiptPublic(journal.secret);

  for (const row of db.prepare('SELECT * FROM corrections ORDER BY number').all()) {
    const opened = eventOne(events, row.assignment, 'correction-opened',
      d => d.number === row.number);
    if (!opened || opened.at !== row.opened ||
        opened.details.assignment !== row.assignment || opened.details.seq !== row.seq ||
        opened.details.channel !== row.channel || opened.details.defect !== row.defect ||
        canonical(opened.details.basis) !== row.basis) {
      findings.push(issue('correction', String(row.number), 'opened-event'));
    }
    const reviewed = eventOne(events, row.assignment, 'correction-reviewed',
      d => d.number === row.number);
    if (row.state === 'requested') {
      if (reviewed) findings.push(issue('correction', String(row.number), 'unexpected-review'));
    } else if (!reviewed || reviewed.at !== row.reviewed ||
        reviewed.details.decision !== (row.state === 'approved' ? 'approve' : 'reject') ||
        reviewed.details.note !== row.review_note ||
        (row.state === 'approved' ? reviewed.details.deadline !== row.deadline : row.deadline !== null)) {
      findings.push(issue('correction', String(row.number), 'review-event'));
    }
  }

  for (const row of db.prepare('SELECT * FROM correction_claims ORDER BY correction').all()) {
    const correction = db.prepare('SELECT assignment FROM corrections WHERE number=?').get(row.correction);
    const envelope = { value: JSON.parse(row.payload), proof: row.proof };
    const claimed = correction && eventOne(events, correction.assignment, 'correction-claimed',
      d => d.number === row.correction && d.source === row.source && d.epoch === row.epoch);
    const receipt = envelope.value;
    if (!claimed || claimed.at !== row.at || !verifyReceipt(pub, envelope) ||
        receipt.kind !== cwire.CLAIM_RECEIPT_KIND || receipt.correction !== row.correction ||
        receipt.source !== row.source || receipt.epoch !== row.epoch) {
      findings.push(issue('correction-claim', row.correction + '/' + row.source, 'evidence'));
    }
  }

  const issuedEvents = new Set();
  for (const row of db.prepare('SELECT * FROM correction_versions ORDER BY id').all()) {
    const correction = db.prepare('SELECT * FROM corrections WHERE number=?').get(row.correction);
    if (!correction) {
      findings.push(issue('correction-version', String(row.id), 'missing-case'));
      continue;
    }
    const received = eventOne(events, correction.assignment, 'correction-received',
      d => d.versionId === row.id);
    if (!received || received.at !== row.received || received.details.checksum !== row.checksum ||
        received.details.correction !== row.correction || received.details.seq !== row.seq ||
        received.details.channel !== row.channel || received.details.amount !== row.amount ||
        received.details.stamp !== row.stamp) {
      findings.push(issue('correction-version', String(row.id), 'received-event'));
    }
    if (canonical(JSON.parse(row.payload)) !== row.payload) {
      findings.push(issue('correction-version', String(row.id), 'payload'));
    }
    const assignment = db.prepare('SELECT source,epoch FROM assignments WHERE code=?').get(correction.assignment);
    const credential = db.prepare('SELECT secret FROM credentials WHERE source=? AND epoch=?')
      .get(assignment.source, assignment.epoch);
    try {
      const parsed = JSON.parse(row.envelope);
      const checked = cwire.authenticate(credential.secret, parsed);
      if (checked.checksum !== row.checksum || row.proof !== parsed.proof) {
        findings.push(issue('correction-version', String(row.id), 'binding'));
      }
    } catch {
      findings.push(issue('correction-version', String(row.id), 'authentication'));
    }
    for (const receipt of db.prepare('SELECT * FROM correction_receipts WHERE version_id=? ORDER BY number')
        .all(row.id)) {
      const envelope = { value: JSON.parse(receipt.payload), proof: receipt.proof };
      const issued = eventOne(events, correction.assignment, 'correction-receipt-issued',
        d => d.number === receipt.number && d.versionId === row.id);
      issuedEvents.add(receipt.number);
      if (!issued || issued.at !== receipt.at ||
          issued.details.proofHash !== digest(envelope) ||
          !verifyReceipt(pub, envelope)) {
        findings.push(issue('correction-receipt', String(receipt.number), 'evidence'));
        continue;
      }
      const value = envelope.value;
      if (value.kind !== cwire.CORRECTION_RECEIPT_KIND || value.correction !== row.correction ||
          value.versionId !== row.id || value.checksum !== row.checksum ||
          value.assignment !== correction.assignment || value.seq !== row.seq ||
          value.channel !== row.channel || value.state !== 'received') {
        findings.push(issue('correction-receipt', String(receipt.number), 'binding'));
      }
    }
  }

  for (const list of events.values()) {
    for (const entry of list.filter(e => e.kind === 'correction-receipt-issued')) {
      if (!issuedEvents.has(entry.details.number)) {
        findings.push(issue('correction-receipt', String(entry.details.number), 'missing-record'));
      }
    }
  }
  return findings;
}

// 已发布报告中的更正引用必须等于报告发布截点前账本事件折叠出的当时可用版本，
// 并且每份更正回执仍可独立验证。
export function reportCorrectionFindings(db, reportRow, journal) {
  const findings = [];
  const summary = JSON.parse(reportRow.summary);
  const refs = summary.corrections ?? [];
  const published = db.prepare("SELECT number FROM journal WHERE kind='report-published' AND subject=?")
    .get(String(reportRow.number));
  if (!published) return findings;
  const prefixEvents = db.prepare('SELECT * FROM journal WHERE number<? ORDER BY number')
    .all(published.number).map(row => ({ ...row, details: JSON.parse(row.details) }));
  const folded = foldCorrectionRefs(prefixEvents);
  const byNumber = new Map(folded.map(ref => [ref.number, ref]));
  const pub = receiptPublic(journal.secret);
  const seen = new Set();
  for (const ref of refs) {
    if (seen.has(ref.number)) findings.push(issue('report', String(reportRow.number), 'correction-duplicate'));
    seen.add(ref.number);
    const expected = byNumber.get(ref.number);
    if (!expected || canonical(expected) !== canonical(ref)) {
      findings.push(issue('report', String(reportRow.number), 'correction-projection'));
      continue;
    }
    const signed = db.prepare('SELECT payload,proof FROM correction_receipts WHERE correction=? AND checksum=?')
      .get(ref.number, ref.checksum);
    if (!signed) {
      findings.push(issue('report', String(reportRow.number), 'correction-receipt-missing'));
      continue;
    }
    const envelope = { value: JSON.parse(signed.payload), proof: signed.proof };
    if (!verifyReceipt(pub, envelope)) {
      findings.push(issue('report', String(reportRow.number), 'correction-receipt-signature'));
    }
  }
  return findings;
}
