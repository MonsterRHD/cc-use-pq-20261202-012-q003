// 更正版本仲裁与摘要投影的纯函数。
// 实时办理从关系表装载事实，历史核验从哈希账本事件折叠事实，
// 两条路径必须产出同一套更正依据引用，报告重放才能逐字节一致。

export function itemKey(assignment, seq, channel) {
  return assignment + '/' + seq + '/' + channel;
}

// 更正依据在报告摘要中的规范引用形状。
export function refFromWinner(caseRow, winner, receiptNumber, version) {
  return {
    number: caseRow.number,
    assignment: caseRow.assignment,
    seq: winner.seq,
    channel: winner.channel,
    defect: caseRow.defect,
    checksum: winner.checksum,
    amount: winner.amount,
    stamp: winner.stamp,
    version,
    versionId: winner.id,
    receiptNumber: receiptNumber ?? null,
    received: winner.received,
  };
}

export function compareRefs(left, right) {
  if (left.assignment !== right.assignment) return left.assignment < right.assignment ? -1 : 1;
  if (left.seq !== right.seq) return left.seq - right.seq;
  if (left.channel !== right.channel) return left.channel < right.channel ? -1 : 1;
  return left.number - right.number;
}

// 仲裁规则：同一获准项的每个真实收件版本都留证；
// 只有在批准期限内通过身份、范围与旧观测绑定的版本才会入库，
// 其中真实收件次序（版本自增 id）最后的版本为当前可用版本，
// 更早的不同版本标记为被重送取代，但永不删除、永不改写原始链。
export function resolveWinners(cases, versionsByCorrection, receiptNumberByVersion) {
  const refs = [];
  for (const caseRow of cases) {
    if (caseRow.state !== 'approved') continue;
    const versions = (versionsByCorrection.get(caseRow.number) ?? [])
      .slice().sort((a, b) => a.id - b.id);
    if (!versions.length) continue;
    const winner = versions[versions.length - 1];
    refs.push(refFromWinner(caseRow, winner,
      receiptNumberByVersion.get(winner.id) ?? null, versions.length));
  }
  return refs.sort(compareRefs);
}

// 从账本事件折叠出与 resolveWinners 同形的引用（用于历史重放）。
export function foldCorrectionRefs(events) {
  const opened = new Map();
  const approved = new Map();
  const received = new Map();
  const receiptNumber = new Map();
  for (const row of events) {
    const d = row.details;
    if (row.kind === 'correction-opened') {
      opened.set(d.number, { number: d.number, assignment: d.assignment, seq: d.seq,
        channel: d.channel, defect: d.defect, state: 'requested' });
    } else if (row.kind === 'correction-reviewed') {
      if (d.decision === 'approve') approved.set(d.number, d);
    } else if (row.kind === 'correction-received') {
      if (!received.has(d.correction)) received.set(d.correction, []);
      received.get(d.correction).push({
        id: d.versionId, checksum: d.checksum, received: d.received ?? row.at,
        seq: d.seq, channel: d.channel, stamp: d.stamp, amount: d.amount,
      });
    } else if (row.kind === 'correction-receipt-issued') {
      receiptNumber.set(d.versionId, d.number);
    }
  }
  const refs = [];
  for (const [number, caseRow] of opened) {
    if (!approved.has(number)) continue;
    const versions = (received.get(number) ?? []).slice().sort((a, b) => a.id - b.id);
    if (!versions.length) continue;
    const winner = versions[versions.length - 1];
    refs.push(refFromWinner(caseRow, winner, receiptNumber.get(winner.id) ?? null, versions.length));
  }
  return refs.sort(compareRefs);
}

export function refsForChannel(refs, channel, cut) {
  return refs.filter(ref => ref.channel === channel &&
    (cut === undefined || (ref.stamp >= cut.starts && ref.stamp < cut.ends)));
}
