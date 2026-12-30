// PURPOSE multi-user credential store for feishu bridge (scrypt hash + reversible appSecret encrypt) | INPUT users.json + master-key | OUTPUT load/save/users CRUD | VERIFY node skills/feishu-bridge/scripts/multi-user-store.test.mjs | FITS multi-user feishu bridge upgrade (each user own bot) | SCOPE project-local
/**
 * 多用户凭据存储 —— 飞书桥多用户升级第 1 轮
 *
 * 职责：
 *   - users.json 读写（每用户：用户名/密码hash/appSecret加密/pi注册信息）
 *   - 主密钥 .secrets/.master-key（首次启动生成随机32字节，权限600）
 *   - 密码：scrypt hash（不可逆，登录校验）
 *   - appSecret：scrypt 可逆加密（桥要解密连飞书 WS）
 *   - apikey 脱敏显示（只让改不让看）
 *
 * 安全：
 *   - 主密钥文件权限 600（只桥进程可读）
 *   - 密码 scrypt hash + 随机 salt（不可逆）
 *   - appSecret scrypt 加密（可逆，主密钥泄露才能解）
 */

import crypto from 'node:crypto';

// 生成随机密码（用于首次启动的默认用户）
function generateRandomPassword() {
  return crypto.randomBytes(16).toString('base64url');
}
// 首次启动口令：可由 PI_FEISHU_BOOTSTRAP_PASSWORD 预设（自动化/测试用），否则随机生成并打印一次。
function bootstrapPassword() {
  return process.env.PI_FEISHU_BOOTSTRAP_PASSWORD || generateRandomPassword();
}
function printBootstrap(pw) {
  // ★ 审计 P1-2b 修复：密码不再进 stdout——systemd/launchd 下 console 输出会进 journal/日志被收集。
  //   改写 600 权限文件、只打印路径；写盘失败才退回打印（纯本地终端场景）。
  let pwFile = null;
  try {
    fs.mkdirSync(SECRETS_DIR, { recursive: true });
    pwFile = path.join(SECRETS_DIR, 'initial-password');
    fs.writeFileSync(pwFile, pw + '\n', { mode: 0o600 });
    try { fs.chmodSync(pwFile, 0o600); } catch { /* 创建时已 600 */ }
  } catch { pwFile = null; }
  console.log('');
  console.log('╔═══════════════════════════════════════════════════════════════╗');
  console.log('║  首次启动：已创建默认用户 default                              ║');
  if (pwFile) console.log(`║  密码已写入 ${pwFile}（600）`);
  else console.log(`║  密码: ${pw}  ║`);
  console.log('║  请用此密码登录配置页，登录后请立即修改密码                    ║');
  console.log('╚═══════════════════════════════════════════════════════════════╝');
  console.log('');
}

import fs from 'node:fs';
import path from 'node:path';

const HERE = path.dirname(new URL(import.meta.url).pathname);
// ★ 布局适配（RoundB前复核）：仓库布局（scripts/）→ .. 是技能根；平铺布局（脚本与资源同级）→ 脚本同级。
//   旧代码恒 join '..' → 平铺部署时指向包外（与 B-1 双布局探测同类问题）
const SECRETS_DIR = process.env.PI_FEISHU_SECRETS || (path.basename(HERE) === 'scripts' ? path.join(HERE, '..', '.secrets') : path.join(HERE, '.secrets'));
const USERS_FILE = path.join(SECRETS_DIR, 'feishu-users.json');
const MASTER_KEY_FILE = path.join(SECRETS_DIR, '.master-key');

const SCRYPT_KEYLEN = 32;
const SCRYPT_COST = 16384; // N=2^14，Node 默认推荐
const SCRYPT_SALTLEN = 16;

// ── 主密钥：首次启动生成随机 32 字节，权限 600 ──
function loadOrCreateMasterKey() {
  try {
    const key = fs.readFileSync(MASTER_KEY_FILE);
    if (key.length === 32) return key;
    console.warn('[multi-user] 主密钥长度异常，重新生成');
  } catch { /* 没有就生成 */ }
  const key = crypto.randomBytes(32);
  fs.mkdirSync(SECRETS_DIR, { recursive: true });
  fs.writeFileSync(MASTER_KEY_FILE, key, { mode: 0o600 });
  console.log('[multi-user] 生成新主密钥 .secrets/.master-key（权限 600）');
  return key;
}

let MASTER_KEY = null;
function getMasterKey() {
  if (!MASTER_KEY) MASTER_KEY = loadOrCreateMasterKey();
  return MASTER_KEY;
}

// ── scrypt hash（密码，不可逆）──
export function hashPassword(password) {
  const salt = crypto.randomBytes(SCRYPT_SALTLEN);
  const hash = crypto.scryptSync(String(password), salt, SCRYPT_KEYLEN, { N: SCRYPT_COST, r: 8, p: 1 });
  return `scrypt$${SCRYPT_COST}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  try {
    const [alg, costStr, saltHex, hashHex] = String(stored).split('$');
    if (alg !== 'scrypt') return false;
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(password), salt, expected.length, { N: Number(costStr), r: 8, p: 1 });
    return crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}

// ── scrypt 可逆加密（appSecret，桥要解密连飞书）──
// 格式：enc$<iv_hex>$<tag_hex>$<ciphertext_hex>
export function encryptSecret(plaintext) {
  const key = getMasterKey();
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc$${iv.toString('hex')}$${tag.toString('hex')}$${enc.toString('hex')}`;
}

export function decryptSecret(stored) {
  try {
    const [alg, ivHex, tagHex, dataHex] = String(stored).split('$');
    if (alg !== 'enc') throw new Error('bad format');
    const key = getMasterKey();
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const data = Buffer.from(dataHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch { return null; }
}

// ── apikey 脱敏（只让改不让看）──
export function maskSecret(encrypted) {
  const plain = decryptSecret(encrypted);
  if (!plain) return '********';
  // 显示前 4 后 4，中间脱敏（appSecret 为高熵长串，仅露首尾便于人工识别；审计 P1-2d：注释不再放疑似真实 ID）
  if (plain.length <= 8) return plain[0] + '***' + plain[plain.length - 1];
  return plain.slice(0, 4) + '***' + plain.slice(-4);
}

// ── users.json 读写 ──
export function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); }
  catch { return { users: {} }; }
}

export function saveUsers(data) {
  fs.mkdirSync(SECRETS_DIR, { recursive: true });
  fs.writeFileSync(USERS_FILE, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
}

// ── 用户 CRUD ──
export function addUser(username, password, appId, appSecret, opts = {}) {
  const data = loadUsers();
  const key = String(username).trim().toLowerCase();
  if (!key) throw new Error('用户名不能为空');
  // ★ 审计 P1-1 修复：用户名白名单——允许中文/字母/数字/_ . -（1–32），挡掉 HTML/JS 元字符（< > " ' & 等）。
  //   渲染端（web-config）已同改 textContent 双保险；白名单在入库口再挡一道（防存储型 XSS 源头）。
  if (!/^[\p{L}\p{N}_.\-]{1,32}$/u.test(key)) throw new Error('用户名仅限中文、字母、数字、_ . -，长度 1–32');
  if (data.users[key]) throw new Error(`用户 ${username} 已存在`);
  // P0-1 修复：只接受白名单字段，不展开整个 body
  const safeOpts = {};
  if (opts.piHost) safeOpts.piHost = String(opts.piHost).trim();
  if (opts.piPort) safeOpts.piPort = Number(opts.piPort);
  if (opts.injectToken) safeOpts.injectToken = String(opts.injectToken).trim();
  data.users[key] = {
    username,
    passwordHash: hashPassword(password),
    appId: String(appId || '').trim(),
    appSecretEnc: encryptSecret(appSecret),
    createdAt: Date.now(),
    ...safeOpts,
  };
  saveUsers(data);
  return data.users[key];
}

export function updateUser(username, patch) {
  const data = loadUsers();
  const key = String(username).trim().toLowerCase();
  if (!data.users[key]) throw new Error(`用户 ${username} 不存在`);
  const u = data.users[key];
  if (patch.password) u.passwordHash = hashPassword(patch.password);
  if (patch.appId !== undefined) u.appId = String(patch.appId).trim();
  if (patch.appSecret) u.appSecretEnc = encryptSecret(patch.appSecret);
  if (patch.piHost !== undefined) u.piHost = patch.piHost;
  if (patch.piPort !== undefined) u.piPort = patch.piPort;
  if (patch.injectToken !== undefined) u.injectToken = patch.injectToken;
  saveUsers(data);
  return u;
}

export function deleteUser(username) {
  const data = loadUsers();
  const key = String(username).trim().toLowerCase();
  if (!data.users[key]) throw new Error(`用户 ${username} 不存在`);
  delete data.users[key];
  saveUsers(data);
}

export function getUser(username) {
  const data = loadUsers();
  return data.users[String(username).trim().toLowerCase()] || null;
}

export function listUsers() {
  const data = loadUsers();
  return Object.values(data.users).map((u) => ({
    username: u.username,
    appId: u.appId,
    appSecretMasked: maskSecret(u.appSecretEnc),
    createdAt: u.createdAt,
    piHost: u.piHost || null,
    piPort: u.piPort || null,
  }));
}

// ── 登录校验 ──
export function authenticate(username, password) {
  const u = getUser(username);
  if (!u) return { ok: false, error: '用户不存在' };
  if (!verifyPassword(password, u.passwordHash)) return { ok: false, error: '密码错误' };
  return { ok: true, user: { username: u.username, appId: u.appId } };
}

// ── 取明文 appSecret（桥连飞书 WS 用，内部调用，不外泄）──
export function getPlainAppSecret(username) {
  const u = getUser(username);
  if (!u) return null;
  return decryptSecret(u.appSecretEnc);
}

// ── 单用户兜底：没有 users.json 时，从旧 feishu.json 迁移；都没有则建空壳 default ──
export function ensureDefaultUser() {
  const data = loadUsers();
  if (Object.keys(data.users).length > 0) return; // 已有用户，不兜底
  const pw = bootstrapPassword(); // 两个分支共用，且都会打印一次
  // ① 尝试从旧 feishu.json 迁移
  try {
    const oldCfg = JSON.parse(fs.readFileSync(path.join(SECRETS_DIR, 'feishu.json'), 'utf8'));
    if (oldCfg.appId && oldCfg.appSecret) {
      data.users['default'] = {
        username: 'default',
        passwordHash: hashPassword(pw),
        appId: oldCfg.appId,
        appSecretEnc: encryptSecret(oldCfg.appSecret),
        createdAt: Date.now(),
        migratedFrom: 'feishu.json',
      };
      saveUsers(data);
      console.log('[multi-user] 从 feishu.json 迁移默认用户 default');
      printBootstrap(pw);
      return;
    }
  } catch { /* 旧配置不存在，走② */ }
  // ② 没有旧配置 → 建空壳 default 用户（首次启动生成随机密码并打印）
  data.users['default'] = {
    username: 'default',
    passwordHash: hashPassword(pw),
    appId: '',
    appSecretEnc: encryptSecret(''),
    createdAt: Date.now(),
    placeholder: true, // 标记：凭据未填，用户需登录补全
  };
  saveUsers(data);
  printBootstrap(pw);
}