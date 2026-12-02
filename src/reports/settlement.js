// 报告结算层：原始物化观测永不被更正改写；更正只作为叠加依据参与结算，
// 并在渠道摘要中留下可追溯的补充引用。实时与历史重放共用本模块，
// 保证同一事实截面生成的报告摘要逐字节一致。

function stats(amounts) {
  return { min: Math.min(...amounts), max: Math.max(...amounts),
    sum: amounts.reduce((a, b) => a + b, 0), count: amounts.length };
}

// 计算某渠道在更正叠加后的有效读数：原始 ok 读数 + 合法更正填补的槽位。
export function channelSummary({ channel, material, refs, reasons }) {
  const selected = material.filter(one => one.channel === channel);
  const okRows = selected.filter(one => one.quality === 'ok');
  const applied = refs.filter(ref => ref.channel === channel);
  const correctedSeqs = new Set(applied.map(ref => ref.seq));

  const amounts = okRows.map(one => one.amount);
  for (const ref of applied) {
    const slot = selected.find(one => one.seq === ref.seq);
    if (!slot || slot.quality !== 'ok') amounts.push(ref.amount);
  }

  const remainingUncertain = selected
    .filter(one => one.quality !== 'ok' && !correctedSeqs.has(one.seq)).length;

  return {
    channel,
    accepted: selected.length,
    valid: amounts.length,
    uncertain: remainingUncertain,
    corrected: applied.map(ref => ({
      number: ref.number, seq: ref.seq, checksum: ref.checksum, amount: ref.amount,
      version: ref.version, receiptNumber: ref.receiptNumber,
    })),
    value: reasons.length || !amounts.length ? null : stats(amounts),
    reasons,
  };
}

// 与旧口径一致的可用数检查：原始 ok 读数加上合法更正填补的槽位。
export function usableCount(material, channel, refs) {
  const selected = material.filter(one => one.channel === channel);
  let count = selected.filter(one => one.quality === 'ok').length;
  for (const ref of refs.filter(one => one.channel === channel)) {
    const slot = selected.find(one => one.seq === ref.seq);
    if (!slot || slot.quality !== 'ok') count++;
  }
  return count;
}
