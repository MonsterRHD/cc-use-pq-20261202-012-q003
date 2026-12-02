import { randomBytes } from 'node:crypto';
import { readPrivate, load, saveObject, save } from './persistence/files.js';
import { canonical, Problem, fail, integer } from './contract.js';
import * as archive from './persistence/archive.js';
import { Center } from './center.js';
import * as deliveryRecovery from './ingest/recovery.js';
import { verifyBundle } from './reports/bundle.js';
import { Outbox } from './ingest/outbox.js';
import { CorrectionBox } from './ingest/correctionBox.js';
import { createServer, listen } from './ingest/transport.js';

const HELP = `fieldwatch-ledger
  demo
  init <账本路径> <签章材料文件>
  key <输出文件>
  operate <账本> <签章材料> <动作> [JSON文件]
  serve <账本> <签章材料> <本机端口>
  freeze <账本> <签章材料> <备份路径> <清单路径>
  verify-copy <账本> <签章材料> <备份路径> <清单路径>
  submit <账本> <签章材料> <帧或更正JSON>
  outbox <目录> <配置JSON> append <读数JSON>
  outbox <目录> <配置JSON> report
  outbox <目录> <配置JSON> send <端口> [数量]
  outbox <目录> <配置JSON> correction-pull <端口>
  outbox <目录> <配置JSON> correction-claim <端口> <更正号>
  outbox <目录> <配置JSON> correction-append <规格JSON>
  outbox <目录> <配置JSON> correction-send <端口>
  outbox <目录> <配置JSON> correction-report|correction-audit
  correction <目录> <配置JSON> pull <端口>
  correction <目录> <配置JSON> claim <端口> <更正号>
  correction <目录> <配置JSON> append <更正规格JSON>
  correction <目录> <配置JSON> send <端口>
  correction <目录> <配置JSON> report|audit
需要规范 JSON 文件，可使用 API 或 canonical 函数生成。
更正办理动作：open-correction、review-correction（别名 approve-correction/reject-correction）、corrections、correction。
`;

function key(path) {
  return readPrivate(path,64).toString('ascii');
}

async function run(args) {
  if (!args.length || args[0] === 'help') {
    process.stdout.write(HELP);
    return null;
  }
  const [mode,...rest] = args;
  if (mode === 'demo') {
    const { demo } = await import('./demo.js');
    return await demo();
  }
  if (mode === 'key' && rest.length === 1) {
    return { output: save(rest[0],randomBytes(32).toString('hex')) };
  }
  if (mode==='verify-bundle' && rest.length===2) {
    return verifyBundle(readPrivate(rest[0],88).toString('ascii'),load(rest[1],16*1024*1024));
  }
  if (mode === 'outbox' && rest.length >= 3) {
    const [folder, config, action, ...options] = rest;
    const outboxConfig = load(config);
    const outbox = new Outbox(folder, outboxConfig);
    if (action === 'append' && options.length === 1) {
      const input = load(options[0]);
      return outbox.append(input.stamp,input.readings);
    }
    if (action === 'audit' && options.length===0) return deliveryRecovery.audit(outbox);
    if (action === 'bind' && options.length===1) return deliveryRecovery.bind(outbox,load(options[0]));
    if (action === 'handoff' && options.length<=1) return deliveryRecovery.handoff(outbox,options.length?load(options[0]):{});
    if (action === 'report' && options.length === 0) return outbox.report();
    if (action === 'send' && options.length <= 2 && options.length >= 1) {
      return outbox.transmit(Number(options[0]), options[1] === undefined ? 24 : Number(options[1]));
    }
    // 同一采集发件目录内的更正办理：旧帧就在本目录，更正文件与回执用 corr-* 命名。
    const corrBox = () => new CorrectionBox(folder, outboxConfig, folder);
    if (action === 'correction-pull' && options.length === 1) return corrBox().pull(Number(options[0]));
    if (action === 'correction-claim' && options.length === 2) {
      return corrBox().claim(Number(options[0]), Number(options[1]));
    }
    if (action === 'correction-append' && options.length === 1) return corrBox().append(load(options[0]));
    if (action === 'correction-send' && options.length === 1) return corrBox().transmit(Number(options[0]));
    if (action === 'correction-report' && options.length === 0) return corrBox().report();
    if (action === 'correction-audit' && options.length === 0) return corrBox().audit();
    fail('action','未知发件操作');
  }
  if (mode === 'correction' && rest.length >= 3) {
    const [folder, configPath, action, ...options] = rest;
    const configuration = load(configPath);
    const box = new CorrectionBox(folder, configuration, configuration.frameFolder ?? null);
    if (action === 'pull' && options.length === 1) return box.pull(Number(options[0]));
    if (action === 'claim' && options.length === 2) return box.claim(Number(options[0]), Number(options[1]));
    if (action === 'append' && options.length === 1) return box.append(load(options[0]));
    if (action === 'send' && options.length === 1) return box.transmit(Number(options[0]));
    if (action === 'report' && options.length === 0) return box.report();
    if (action === 'audit' && options.length === 0) return box.audit();
    fail('action','未知更正发件操作');
  }
  if (rest.length < 2) fail('action','缺少账本或签章材料');
  const [path, keyfile, ...options] = rest;
  const center = new Center(path,key(keyfile),undefined,mode === 'init');
  try {
    if (mode === 'init' && !options.length) return { database: path };
    if (mode === 'operate' && options.length >= 1 && options.length <= 2) {
      return center.operate(options[0],options[1] ? load(options[1]) : {});
    }
    if (mode === 'freeze' && options.length===2) {
      const result=await archive.freeze(center,options[0]);
      return {manifest:saveObject(options[1],result)};
    }
    if (mode==='verify-copy' && options.length===2) return archive.verify(center,options[0],load(options[1]));
    if (mode==='attest-copy' && options.length===2) return {manifest:saveObject(options[1],archive.attest(center,options[0]))};
    if (mode === 'submit' && options.length === 1) return center.submit(load(options[0]));
    if (mode === 'serve' && options.length === 1) {
      const server = createServer(center);
      process.stdout.write('127.0.0.1:' + await listen(server,Number(options[0])) + '\n');
      await new Promise(resolve => {
        process.once('SIGINT', () => server.close(resolve));
        process.once('SIGTERM', () => server.close(resolve));
      });
      return { closed: true };
    }
    fail('action','未知办理操作');
  } finally {
    center.close();
  }
}

process.umask(0o077);
try {
  const result = await run(process.argv.slice(2));
  if (result !== null) {
    console.log(canonical(result));
    if (result.ok === false || result.valid === false) process.exitCode=3;
  }
} catch (error) {
  console.error(canonical({ error: error instanceof Problem ? error.code : 'internal',
    message: error instanceof Problem ? error.message : error.name }));
  process.exitCode=2;
}
