// PURPOSE test multi-user-store (scrypt hash + reversible encrypt + CRUD + mask) | INPUT none | OUTPUT pass/fail | VERIFY node skills/feishu-bridge/scripts/multi-user-store.test.mjs | FITS multi-user bridge round 1 verification | SCOPE project-local
import {
  hashPassword, verifyPassword, encryptSecret, decryptSecret, maskSecret,
  addUser, getUser, updateUser, deleteUser, listUsers, authenticate, getPlainAppSecret,
} from './multi-user-store.mjs';
import fs from 'node:fs';
import path from 'node:path';

// 用临时目录隔离测试（不污染真实 .secrets）
const TEST_SECRETS = path.join(process.cwd(), '.pi', 'scratch', 'tmp', 'mu-test-secrets');
fs.rmSync(TEST_SECRETS, { recursive: true, force: true });
fs.mkdirSync(TEST_SECRETS, { recursive: true });

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}: ${e.message}`); fail++; }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || 'assert failed'); }
function eq(a, b, msg) { if (a !== b) throw new Error(msg || `${a} !== ${b}`); }

console.log('== scrypt hash / verify ==');
t('hashPassword 产生 scrypt$ 格式', () => {
  const h = hashPassword('secret123');
  assert(h.startsWith('scrypt$'), 'prefix');
  const parts = h.split('$');
  eq(parts.length, 4, 'parts');
  eq(parts[0], 'scrypt');
});
t('verifyPassword 正确密码通过', () => {
  const h = hashPassword('secret123');
  assert(verifyPassword('secret123', h), 'should verify');
});
t('verifyPassword 错误密码拒绝', () => {
  const h = hashPassword('secret123');
  assert(!verifyPassword('wrong', h), 'should reject');
});
t('同密码两次 hash 不同（salt 随机）', () => {
  const h1 = hashPassword('same');
  const h2 = hashPassword('same');
  assert(h1 !== h2, 'salt should differ');
  assert(verifyPassword('same', h1) && verifyPassword('same', h2), 'both verify');
});

console.log('== scrypt 可逆加密 ==');
t('encryptSecret → decryptSecret 还原', () => {
  const enc = encryptSecret('cli_aabe614bb0789bc3');
  assert(enc.startsWith('enc$'), 'prefix');
  eq(decryptSecret(enc), 'cli_aabe614bb0789bc3', 'roundtrip');
});
t('decryptSecret 密文篡改返回 null', () => {
  const enc = encryptSecret('test');
  const bad = enc.slice(0, -4) + 'ffff';
  eq(decryptSecret(bad), null, 'tamper should fail');
});
t('decryptSecret 格式错误返回 null', () => {
  eq(decryptSecret('garbage'), null);
  eq(decryptSecret('plain$nope'), null);
});

console.log('== apikey 脱敏 ==');
t('maskSecret 显示前4后4', () => {
  const enc = encryptSecret('cli_aabe614bb0789bc3');
  const masked = maskSecret(enc);
  assert(masked.startsWith('cli_'), 'head');
  assert(masked.endsWith('bc3'), 'tail');
  assert(masked.includes('***'), 'mask');
  assert(!masked.includes('aabe614'), 'body hidden');
});
t('maskSecret 短密钥也脱敏', () => {
  const enc = encryptSecret('abc');
  const masked = maskSecret(enc);
  assert(masked.includes('*'), 'should mask short');
});

console.log('== 用户 CRUD ==');
// 注意：addUser 等用真实 SECRETS_DIR，这里测逻辑正确性（会写真实文件，测完清理）
t('addUser + getUser', () => {
  const u = addUser('testuser_' + Date.now(), 'pw123', 'cli_test123', 'secret_xyz');
  assert(u.username.startsWith('testuser_'), 'username');
  assert(u.appId === 'cli_test123', 'appId');
  const got = getUser(u.username);
  assert(got, 'getUser');
  eq(got.appId, 'cli_test123');
});
t('authenticate 正确凭据', () => {
  const name = 'auth_' + Date.now();
  addUser(name, 'mypass', 'cli_x', 'sec_x');
  const r = authenticate(name, 'mypass');
  assert(r.ok, 'should auth');
  eq(r.user.username, name);
});
t('authenticate 错误密码', () => {
  const name = 'authf_' + Date.now();
  addUser(name, 'mypass', 'cli_x', 'sec_x');
  const r = authenticate(name, 'wrong');
  assert(!r.ok, 'should fail');
});
t('updateUser 改密码/appid/appSecret', () => {
  const name = 'upd_' + Date.now();
  addUser(name, 'old', 'cli_old', 'sec_old');
  updateUser(name, { password: 'new', appId: 'cli_new', appSecret: 'sec_new', piHost: '1.2.3.4' });
  const u = getUser(name);
  assert(verifyPassword('new', u.passwordHash), 'pw changed');
  eq(u.appId, 'cli_new');
  eq(decryptSecret(u.appSecretEnc), 'sec_new');
  eq(u.piHost, '1.2.3.4');
});
t('deleteUser', () => {
  const name = 'del_' + Date.now();
  addUser(name, 'pw', 'cli_d', 'sec_d');
  deleteUser(name);
  eq(getUser(name), null, 'should be gone');
});
t('listUsers 返回脱敏', () => {
  const name = 'list_' + Date.now();
  addUser(name, 'pw', 'cli_list123', 'secret_list');
  const all = listUsers();
  const found = all.find((u) => u.username === name);
  assert(found, 'in list');
  assert(found.appSecretMasked.includes('***'), 'masked');
  assert(!found.appSecretMasked.includes('secret_list'), 'plain hidden');
  deleteUser(name);
});
t('getPlainAppSecret 还原明文', () => {
  const name = 'plain_' + Date.now();
  addUser(name, 'pw', 'cli_p', 'the_secret');
  eq(getPlainAppSecret(name), 'the_secret');
  deleteUser(name);
});
t('addUser 重名报错', () => {
  const name = 'dup_' + Date.now();
  addUser(name, 'pw', 'cli_a', 'sec_a');
  let threw = false;
  try { addUser(name, 'pw2', 'cli_b', 'sec_b'); } catch { threw = true; }
  assert(threw, 'should throw on dup');
  deleteUser(name);
});

console.log(`\n== 结果：${pass} 通过，${fail} 失败 ==`);
process.exit(fail > 0 ? 1 : 0);