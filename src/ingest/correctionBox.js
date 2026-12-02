import { mkdirSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { record, id, integer, secret, fail, matches, sign, digest } from '../contract.js';
import * as files from '../persistence/files.js';
import { send } from './transport.js';
import { verifyReceipt } from './wire.js';
import * as cwire from '../corrections/wire.js';

const CORR_FILE = /^corr-(\d+)-v(\d+)\.json$/;

// 采集端更正发件箱：保管采集端自己当时的原始帧，按中心已批准的具体观测项
// 构造更正版本，经本机 /intake 提交，并校验、留存中心的更正/领取签章回执。
export class CorrectionBox {
  constructor(folder, configuration, framesFolder = null) {
    record(configuration, ['source', 'epoch', 'assignment', 'material', 'receiptMaterial'],
      ['frameFolder']);
    this.identity = { source: id(configuration.source), epoch: integer(configuration.epoch, '代次', 1),
      assignment: id(configuration.assignment) };
    secret(configuration.material);
    if (typeof configuration.receiptMaterial !== 'string' || !/^[a-f0-9]{88}$/.test(configuration.receiptMaterial)) {
      fail('receipt', '回执公钥格式不符');
    }
    this.material = configuration.material;
    this.receiptKey = configuration.receiptMaterial;
    this.folder = folder;
    this.framesFolder = framesFolder ?? folder;
    if (!existsSync(folder)) mkdirSync(folder, { mode: 0o700 });
  }

  read(name, base = this.folder) {
    return files.load(join(base, name));
  }

  framePath(seq) {
    return 'frame-' + String(seq).padStart(3, '0') + '.json';
  }

  claimPath(correction) {
    return 'claim-' + correction + '.json';
  }

  correctionFileName(correction, version) {
    return 'corr-' + correction + '-v' + version + '.json';
  }

  receiptFileName(correction, version) {
    return 'corr-receipt-' + correction + '-v' + version + '.json';
  }

  localVersion(correction) {
    const used = readdirSync(this.folder)
      .map(name => CORR_FILE.exec(name))
      .filter(match => match && Number(match[1]) === correction)
      .map(match => Number(match[2]));
    return used.length ? Math.max(...used) + 1 : 1;
  }

  verifyOwnFrame(raw) {
    record(raw, ['value', 'proof']);
    const value = raw.value;
    if (value.source !== this.identity.source || value.epoch !== this.identity.epoch ||
        value.assignment !== this.identity.assignment) {
      fail('outbox', '旧观测帧不属于本采集身份');
    }
    if (!matches(sign(secret(this.material), 'telemetry', value), raw.proof)) {
      fail('outbox', '本机原始帧签章无法核对');
    }
  }

  // 从发件箱目录中的原始帧读取当时的旧观测，构造一项更正（一个更正只覆盖一项）。
  append(spec) {
    record(spec, ['correction', 'seq', 'channel', 'value']);
    const correction = integer(spec.correction, '更正号', 1);
    const seq = integer(spec.seq, '帧序号', 1, 180);
    const channel = id(spec.channel, '观测量');
    integer(spec.value, '更正读数', 0, 1000);
    const oldRaw = this.read(this.framePath(seq), this.framesFolder);
    this.verifyOwnFrame(oldRaw);
    const reading = oldRaw.value.readings.find(one => one.channel === channel);
    if (!reading) fail('correction_scope', '当时旧帧中没有该观测量，无法对应旧观测');
    if (reading.quality === 'ok') fail('correction_scope', '旧观测已是有效读数，无需更正');
    return this.appendFromFrame(oldRaw, { correction, seq, channel, value: spec.value });
  }

  appendFromFrame(oldRaw, spec) {
    this.verifyOwnFrame(oldRaw);
    const correction = integer(spec.correction, '更正号', 1);
    const seq = integer(spec.seq, '帧序号', 1, 180);
    if (spec.seq !== oldRaw.value.seq) fail('correction_scope', '更正序号与旧帧不符');
    const channel = spec.channel;
    if (!['air-index', 'soil-index', 'light-index'].includes(channel)) fail('value', '观测量名称不符');
    integer(spec.value, '更正读数', 0, 1000);
    const version = this.localVersion(correction);
    const value = { format: 1, kind: cwire.CORRECTION_KIND, ...this.identity, correction,
      seq, channel, stamp: oldRaw.value.stamp, value: spec.value, quality: 'ok',
      oldChecksum: digest(oldRaw) };
    const raw = cwire.envelope(this.material, value);
    const name = this.correctionFileName(correction, version);
    files.saveObject(join(this.folder, name), raw);
    return { file: name, correction, version, checksum: digest(raw) };
  }

  validateClaimReceipt(confirmation, correction) {
    if (!verifyReceipt(this.receiptKey, confirmation)) fail('receipt', '领取确认的中心回执签章不符');
    const value = confirmation.value;
    record(value, ['format', 'kind', 'correction', 'assignment', 'source', 'epoch',
      'seq', 'channel', 'defect', 'deadline', 'claimedAt', 'duplicate']);
    if (value.kind !== cwire.CLAIM_RECEIPT_KIND || value.correction !== correction ||
        value.assignment !== this.identity.assignment || value.source !== this.identity.source ||
        value.epoch !== this.identity.epoch) {
      fail('receipt', '领取回执不属于本次获准更正');
    }
    return value;
  }

  async claim(port, correction) {
    integer(port, '本机端口', 1, 65535);
    correction = integer(correction, '更正号', 1);
    const path = join(this.folder, this.claimPath(correction));
    if (existsSync(path)) {
      const saved = files.load(path);
      return this.validateClaimReceipt(saved, correction);
    }
    const request = cwire.claimEnvelope(this.material,
      { format: 1, kind: cwire.CLAIM_KIND, ...this.identity, correction });
    const confirmation = await send(port, request);
    const value = this.validateClaimReceipt(confirmation, correction);
    files.saveObject(path, confirmation);
    return value;
  }

  async pull(port) {
    integer(port, '本机端口', 1, 65535);
    const request = cwire.pullEnvelope(this.material,
      { format: 1, kind: cwire.PULL_KIND, ...this.identity });
    const confirmation = await send(port, request);
    if (!verifyReceipt(this.receiptKey, confirmation)) fail('receipt', '获准范围回执签章不符');
    const value = confirmation.value;
    record(value, ['format', 'kind', 'at', 'identity', 'grants']);
    if (value.kind !== cwire.PULL_RECEIPT_KIND ||
        value.identity.assignment !== this.identity.assignment ||
        value.identity.source !== this.identity.source || value.identity.epoch !== this.identity.epoch) {
      fail('receipt', '获准范围回执身份不符');
    }
    return value;
  }

  storedCorrections() {
    return readdirSync(this.folder)
      .map(name => ({ name, match: CORR_FILE.exec(name) }))
      .filter(entry => entry.match)
      .map(entry => ({ file: entry.name, correction: Number(entry.match[1]),
        version: Number(entry.match[2]), raw: this.read(entry.name) }))
      .sort((a, b) => a.correction - b.correction || a.version - b.version);
  }

  validateCorrectionReceipt(raw, confirmation) {
    if (!verifyReceipt(this.receiptKey, confirmation)) fail('receipt', '更正回执签章不符');
    const value = confirmation.value;
    record(value, ['format', 'kind', 'correction', 'versionId', 'version', 'assignment',
      'seq', 'channel', 'checksum', 'state', 'duplicate', 'at']);
    if (value.kind !== cwire.CORRECTION_RECEIPT_KIND ||
        value.assignment !== this.identity.assignment ||
        value.checksum !== digest(raw) || value.seq !== raw.value.seq ||
        value.channel !== raw.value.channel || value.correction !== raw.value.correction) {
      fail('receipt', '更正回执不属于当前提交版本');
    }
    return value;
  }

  pending() {
    return this.storedCorrections().filter(item =>
      !existsSync(join(this.folder, this.receiptFileName(item.correction, item.version))));
  }

  async transmit(port) {
    integer(port, '本机端口', 1, 65535);
    const pending = this.pending();
    const delivered = [];
    for (const item of pending) {
      const confirmation = await send(port, item.raw);
      const value = this.validateCorrectionReceipt(item.raw, confirmation);
      files.saveObject(join(this.folder, this.receiptFileName(item.correction, item.version)), confirmation);
      delivered.push({ correction: item.correction, version: item.version,
        checksum: digest(item.raw), state: value.state, duplicate: Boolean(value.duplicate),
        receiptNumber: value.versionId });
    }
    return { delivered, ...this.report() };
  }

  report() {
    const items = this.storedCorrections().map(item => {
      const receiptPath = join(this.folder, this.receiptFileName(item.correction, item.version));
      let confirmed = false;
      let state = null;
      if (existsSync(receiptPath)) {
        const confirmation = files.load(receiptPath);
        state = this.validateCorrectionReceipt(item.raw, confirmation).state;
        confirmed = state === 'received';
      }
      return { correction: item.correction, version: item.version, checksum: digest(item.raw),
        confirmed, state };
    });
    return { identity: this.identity, total: items.length, corrections: items };
  }

  audit() {
    const evidence = [];
    const problems = [];
    for (const item of this.storedCorrections()) {
      const path = join(this.folder, this.receiptFileName(item.correction, item.version));
      if (!existsSync(path)) {
        evidence.push({ correction: item.correction, version: item.version, state: 'not-confirmed' });
        continue;
      }
      try {
        const confirmation = files.load(path);
        const value = this.validateCorrectionReceipt(item.raw, confirmation);
        evidence.push({ correction: item.correction, version: item.version, state: value.state,
          at: value.at, checksum: value.checksum });
      } catch (error) {
        problems.push({ correction: item.correction, version: item.version, reason: error.code ?? 'invalid' });
      }
    }
    return { ok: problems.length === 0, identity: this.identity, evidence, problems };
  }
}
