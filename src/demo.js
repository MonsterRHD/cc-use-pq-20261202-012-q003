import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Center } from './center.js';
import { Outbox } from './ingest/outbox.js';
import { CorrectionBox } from './ingest/correctionBox.js';
import { createServer, listen, send } from './ingest/transport.js';
import { envelope } from './ingest/wire.js';
import { verifyBundle } from './reports/bundle.js';
import { digest } from './contract.js';
import { ZERO } from './persistence/journal.js';

export class Fixture {
  constructor(folder, start = 3000000) {
    this.folder = folder;
    this.at = start;
    this.key = randomBytes(32).toString('hex');
    this.path = join(folder,'center.sqlite');
    this.open(true);
    this.apply('add-plot',{plot:'north',label:'合成观测区'});
    this.keys = {};
    this.add('station');
  }

  open(create = false) {
    this.center = new Center(this.path,this.key,() => this.at,create);
  }

  restart() {
    this.center.close();
    this.open();
  }

  apply(action,body) { return this.center.operate(action,body); }

  add(source,plot='north') {
    this.keys[source] = randomBytes(32).toString('hex');
    return this.apply('add-source',{source,plot,label:source,material:this.keys[source]});
  }

  assignment(code='morning',source='station',expected=3,change={}) {
    return this.apply('open-assignment',{assignment:code,source,starts:this.at,ends:this.at+60,
      channels:['air-index','soil-index'],expected,...change});
  }

  frame(seq,previous=ZERO,change={}) {
    const source=change.source ?? 'station';
    const value={format:1,source,epoch:1,assignment:'morning',seq,previous,
      stamp:this.at,readings:[{channel:'air-index',value:200+seq,quality:'ok'},
        {channel:'soil-index',value:400+seq,quality:'ok'}],...change};
    return envelope(this.keys[source],value);
  }

  scope(starts=3000000,ends=3000060,plot='north') {
    return {plot,starts,ends};
  }

  outbox(folder='outbox',source='station',assignment='morning',epoch=1) {
    return new Outbox(join(this.folder,folder),{source,assignment,epoch,
      material:this.keys[source],receiptMaterial:this.apply('receipt-key').publicKey});
  }
}

function ensure(value,message) {
  if (!value) throw new Error(message);
}

export async function demo() {
  const folder=mkdtempSync(join(tmpdir(),'fieldwatch-'));
  const fixture=new Fixture(folder);
  const server=createServer(fixture.center);
  try {
    const port=await listen(server);
    fixture.assignment();
    const first=fixture.frame(1);
    // 全部帧都正确送达，但第二帧的 air-index 被标为不确定——结算时不能出报告。
    const second=fixture.frame(2,digest(first),{readings:[
      {channel:'air-index',value:242,quality:'uncertain'},
      {channel:'soil-index',value:402,quality:'ok'},
    ]});
    const third=fixture.frame(3,digest(second));
    const lost=await send(port,third);
    ensure(lost.value.state==='waiting','乱序未等待');
    const before=fixture.apply('preview',fixture.scope());
    ensure(before.summary.state==='incomplete','缺包没有阻止报告');
    await send(port,first);
    await send(port,second);
    const repeated=await send(port,third);
    ensure(repeated.value.duplicate && repeated.value.high===3,'恢复后没有补齐');
    fixture.at+=181;
    fixture.apply('sweep',{});
    const blocked=fixture.apply('preview',fixture.scope());
    ensure(blocked.summary.state==='incomplete','不确定项未阻止结算');
    ensure(blocked.summary.assignments[0].reasons.includes('unusable-air-index'),'未识别不确定观测量');

    // 1) 管理端对具体异常观测发起更正办理。
    const opened=fixture.apply('open-correction',{assignment:'morning',seq:2,channel:'air-index',
      reason:'现场复核人员找到该观测的有效合成记录；原签章帧保持原样'});
    ensure(opened.number===1 && opened.defect==='uncertain','更正发起事实不符');
    // 2) 独立复核确定唯一允许补充的观测项与期限。
    const deadline=fixture.at+600;
    const reviewed=fixture.apply('review-correction',{number:opened.number,decision:'approve',deadline,
      note:'独立复核：仅允许补充 morning/seq2/air-index，期限前提交'});
    ensure(reviewed.state==='approved','独立复核未批准');

    // 3) 采集端领取获准范围（真实 HTTP + 中心签章领取回执）。
    const receiptKey=fixture.apply('receipt-key').publicKey;
    const box=new CorrectionBox(join(folder,'corrector'),{source:'station',epoch:1,assignment:'morning',
      material:fixture.keys.station,receiptMaterial:receiptKey});
    const claim=await box.claim(port,opened.number);
    ensure(claim.kind==='correction-claim-receipt' && claim.channel==='air-index','领取确认未成立');
    const grants=await box.pull(port);
    ensure(grants.grants.some(g=>g.number===1 && g.claimed===true),'获准范围查询未反映领取');

    // 4) 采集端对应当时旧观测提交两个不同版本；真实收件次序决定可用版本。
    box.appendFromFrame(second,{correction:1,seq:2,channel:'air-index',value:262});
    const firstVersion=await box.transmit(port);
    ensure(firstVersion.delivered[0].state==='received','首个更正版本未被接收');
    box.appendFromFrame(second,{correction:1,seq:2,channel:'air-index',value:265});
    const secondVersion=await box.transmit(port);
    ensure(secondVersion.delivered[0].version===2,'第二个更正版本未被接收');
    const trace=fixture.apply('correction',{number:1});
    ensure(trace.versions.length===2 && trace.usable.amount===265,'版本仲裁结果不符');
    ensure((await box.audit()).ok,'采集端更正回执无法核对');

    // 5) 值班员重新办理报告：重新检查全部应有数据，完整后生成新报告依据。
    const ready=fixture.apply('preview',fixture.scope());
    ensure(ready.summary.state==='complete','合法更正后仍不完整');
    const air=ready.summary.metrics.find(one=>one.channel==='air-index').value;
    ensure(air.sum===201+265+203 && air.count===3,'更正值未进入结算依据');
    ensure(ready.summary.corrections[0].number===1 && ready.summary.corrections[0].amount===265,
      '报告未说明新值来自哪次合法补充');
    const published=fixture.apply('publish-report',{...fixture.scope(),expectChecksum:ready.checksum});
    const proof=fixture.apply('report-proof',{report:published.number});
    ensure(fixture.apply('verify-report',proof).valid,'报告签章不能核对');

    // 6) 历史核验还原新报告中的更正证据，并可独立离线核验更正回执。
    const replay=fixture.apply('historical-report',{report:published.number});
    ensure(replay.valid && replay.corrections===1,'新报告不能按账本重放');
    const bundle=fixture.apply('report-bundle',{report:published.number});
    const verified=verifyBundle(receiptKey,bundle);
    ensure(verified.valid && verified.independentCorrectionReceiptCount===1,'更正证据不能独立核验');
    // 旧帧回执仍只证明旧帧被接收，不包含任何更正认可语义。
    ensure(fixture.apply('verify-receipt',repeated).valid,'旧帧回执失效');
    ensure(!Object.hasOwn(repeated.value,'correction'),'旧回执被误解释为更正批准');

    const audit=fixture.apply('inspect');
    ensure(audit.ok,'账本无法独立核查: '+JSON.stringify(audit.findings));
    return { high:repeated.value.high, report:published.number, complete:true,
      correction:{number:1, item:'morning/2/air-index', versions:trace.versions.length,
        usableAmount:trace.usable.amount, deadline, claimAt:claim.claimedAt,
        correctionReceipts:verified.independentCorrectionReceiptCount},
      audit:audit.counts };
  } finally {
    await new Promise(resolve=>server.close(resolve));
    fixture.center.close();
    rmSync(folder,{recursive:true,force:true});
  }
}
