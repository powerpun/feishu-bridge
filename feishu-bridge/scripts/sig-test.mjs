// PURPOSE sign/verify unit tests for Round B trust model (pi-to-pi sender sig + bridge delivery sig, canonical-string golden lock) | INPUT none | OUTPUT pass/fail | VERIFY node skills/feishu-bridge/scripts/sig-test.mjs | FITS Round B Step1/Step2 regression, canonical drift detection between bridge(.mjs) and client(.ts) | SCOPE project-local
/**
 * Round B 签名信任模型单测（2026-12-30，用户拍板「两步都做」）
 *
 * 覆盖：
 *   1. 规范串黄金锁（两边必须逐字节一致，client 是 TS 无法直接 import → 用字面量 grep 防漂移）
 *   2. 签名/验签 round-trip（2048 RSA，PKCS#8/SPKI PEM——与 client SSH 密钥、桥 bridge-key 同格式）
 *   3. 篡改拒绝 / 错公钥拒绝 / 坏签名不抛异常
 *   4. 桥与 client 源码里的规范串字面量存在性
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  p2pCanonical, injectCanonical, signCanonical, verifyCanonical, SIG_TS_WINDOW_MS,
} from './bridge-lan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}: ${e.message}`); fail++; }
}
function assert(c, m) { if (!c) throw new Error(m || 'assert failed'); }
function eq(a, b, m) { if (a !== b) throw new Error(m || `${JSON.stringify(a)} !== ${JSON.stringify(b)}`); }

// 与 loadOrCreateBridgeKey / loadOrGenerateSSHKeyPair 同格式：2048 RSA, SPKI + PKCS#8 PEM
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const otherPair = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

console.log('== 规范串黄金锁 ==');
t('p2pCanonical 逐字节', () => {
  eq(p2pCanonical('wsA', 'wsB', 'hello', 123), 'pi2p-v1\nwsA\nwsB\nhello\n123');
});
t('injectCanonical 逐字节', () => {
  eq(injectCanonical(123, 'ENC'), 'inject-v1\n123\nENC\n');
  eq(injectCanonical(123, 'ENC', 'txt'), 'inject-v1\n123\nENC\ntxt');
});
t('ts 窗口默认 ±24h（容 157 已知 8h 偏移）', () => {
  eq(SIG_TS_WINDOW_MS, 24 * 3600 * 1000);
});

console.log('== 签名/验签 ==');
t('round-trip（PKCS#8 私钥签 + SPKI 公钥验）', () => {
  const canon = p2pCanonical('AIgateway', 'PrecisePrompt', '任务文本', 1798662149496);
  const sig = signCanonical(privateKey, canon);
  assert(verifyCanonical(publicKey, canon, sig), 'should verify');
});
t('inject 投递签名 round-trip', () => {
  const canon = injectCanonical(1798662149496, 'BASE64BLOB==');
  const sig = signCanonical(privateKey, canon);
  assert(verifyCanonical(publicKey, canon, sig), 'should verify');
});
t('内容篡改 → 拒绝', () => {
  const canon = p2pCanonical('A', 'B', 'original', 123);
  const sig = signCanonical(privateKey, canon);
  assert(!verifyCanonical(publicKey, p2pCanonical('A', 'B', 'tampered', 123), sig), 'tamper must fail');
});
t('ts 篡改 → 拒绝', () => {
  const canon = p2pCanonical('A', 'B', 'x', 123);
  const sig = signCanonical(privateKey, canon);
  assert(!verifyCanonical(publicKey, p2pCanonical('A', 'B', 'x', 124), sig), 'ts tamper must fail');
});
t('错公钥 → 拒绝', () => {
  const canon = p2pCanonical('A', 'B', 'x', 123);
  const sig = signCanonical(privateKey, canon);
  assert(!verifyCanonical(otherPair.publicKey, canon, sig), 'wrong key must fail');
});
t('坏签名/base64垃圾 → false 不抛', () => {
  assert(verifyCanonical(publicKey, 'whatever', 'not-base64-!!!') === false, 'bad sig must return false');
  assert(verifyCanonical(publicKey, 'whatever', '') === false, 'empty sig must return false');
  assert(verifyCanonical(publicKey, 'whatever', Buffer.alloc(256).toString('base64')) === false, 'wrong-len sig must return false');
});
t('公钥 PEM 字符串直验（桥存的是注册时的 PEM 原文）', () => {
  const canon = injectCanonical(1, 'AA==');
  const sig = signCanonical(privateKey, canon);
  assert(verifyCanonical(publicKey.toString(), canon, sig), 'pem string verify');
});

console.log('== 两边字面量防漂移（client TS 无法 import，grep 锁定）==');
t('client 含 pi2p-v1 / inject-v1 规范串字面量', () => {
  const ts = fs.readFileSync(path.join(HERE, '..', 'extensions', 'feishu-sync.ts'), 'utf8');
  assert(ts.includes('pi2p-v1\\n'), 'client missing pi2p-v1 canonical');
  assert(ts.includes('inject-v1\\n'), 'client missing inject-v1 canonical');
});
t('client 签名用 SSH_KEY_PAIR.privateKey + createSign(RSA-SHA256)', () => {
  const ts = fs.readFileSync(path.join(HERE, '..', 'extensions', 'feishu-sync.ts'), 'utf8');
  assert(ts.includes('crypto.createSign(\'RSA-SHA256\')'), 'client missing createSign');
  assert(ts.includes('SSH_KEY_PAIR.privateKey'), 'client missing private key ref');
});
t('桥侧 pi-to-pi 验签走 verifyCanonical+p2pCanonical', () => {
  const src = fs.readFileSync(path.join(HERE, 'bridge-lan.mjs'), 'utf8');
  assert(src.includes('verifyCanonical(senderAgent.sshPublicKey, p2pCanonical('), 'bridge missing strict verify call');
});

console.log(`\n== 结果：${pass} 通过，${fail} 失败 ==`);
process.exit(fail > 0 ? 1 : 0);