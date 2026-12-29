// PURPOSE test web-config handler (login/session/user CRUD/apikey mask over HTTP) | INPUT temp server | OUTPUT pass/fail | VERIFY node skills/feishu-bridge/scripts/web-config.test.mjs | FITS multi-user bridge round 1 verification | SCOPE project-local
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// 隔离测试：用临时 .secrets（不污染真实）
// ★ 必须动态 import：ESM import 提升早于环境变量赋值 → SECRETS_DIR 会读默认路径
const TEST_SECRETS = path.join(process.cwd(), '.pi', 'scratch', 'tmp', 'mu-web-test');
fs.rmSync(TEST_SECRETS, { recursive: true, force: true });
fs.mkdirSync(TEST_SECRETS, { recursive: true });
process.env.PI_FEISHU_SECRETS = TEST_SECRETS;

// 动态 import（设完环境变量再加载模块）
const { createConfigHandler } = await import('./web-config.mjs');

let pass = 0, fail = 0;
function t(name, fn) { return fn().then(() => { console.log(`  ✓ ${name}`); pass++; }).catch((e) => { console.log(`  ✗ ${name}: ${e.message}`); fail++; }); }
function assert(c, m) { if (!c) throw new Error(m || 'assert'); }
function eq(a, b, m) { if (a !== b) throw new Error(m || `${JSON.stringify(a)} !== ${JSON.stringify(b)}`); }

const handler = createConfigHandler();
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  handler(req, res, url).catch((e) => { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); });
});

function req(method, path, body, token, raw = false) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const headers = {};
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const r = http.request({ port: PORT, method, path, headers }, (res) => {
      let s = ''; res.on('data', (c) => s += c); res.on('end', () => resolve({ status: res.statusCode, body: raw ? s : JSON.parse(s || '{}') }));
    });
    if (data) r.write(data);
    r.end();
  });
}

const PORT = 18799;
server.listen(PORT, async () => {
  console.log('== web-config HTTP 测试 ==');

  await t('GET / 返回 HTML', async () => {
    const r = await req('GET', '/', null, null, true);
    eq(r.status, 200);
    assert(r.body.startsWith('<!DOCTYPE html>'), 'html');
    assert(r.body.includes('飞书桥'), 'title');
  });

  await t('未登录访问 /api/users → 401', async () => {
    const r = await req('GET', '/api/users');
    eq(r.status, 401);
    eq(r.body.ok, false);
  });

  let token = '';
  await t('登录 default（测试密码）→ 拿 token', async () => {
    // 测试用：直接设置已知密码（绕过随机密码生成）
    const { hashPassword, saveUsers, loadUsers } = await import('./multi-user-store.mjs');
    const data = loadUsers();
    data.users['default'].passwordHash = hashPassword('test-password-123');
    saveUsers(data);
    
    const r = await req('POST', '/api/login', { username: 'default', password: 'test-password-123' });
    eq(r.status, 200);
    eq(r.body.ok, true);
    assert(r.body.token, 'token');
    token = r.body.token;
  });

  await t('错误密码 → 401', async () => {
    const r = await req('POST', '/api/login', { username: 'default', password: 'wrong' });
    eq(r.status, 401);
    eq(r.body.ok, false);
  });

  await t('登录后 GET /api/users → 200 + 脱敏', async () => {
    const r = await req('GET', '/api/users', null, token);
    eq(r.status, 200);
    eq(r.body.ok, true);
    assert(Array.isArray(r.body.users), 'users array');
    const def = r.body.users.find((u) => u.username === 'default');
    assert(def, 'default user exists');
    assert(def.appSecretMasked.includes('***'), 'masked');
  });

  await t('POST /api/users 增用户', async () => {
    const r = await req('POST', '/api/users', { username: 'test_zs', password: 'pw1', appId: 'cli_test', appSecret: 'sec_test' }, token);
    eq(r.status, 200);
    eq(r.body.ok, true);
  });

  await t('增用户后列表含新用户', async () => {
    const r = await req('GET', '/api/users', null, token);
    const u = r.body.users.find((x) => x.username === 'test_zs');
    assert(u, 'new user in list');
    eq(u.appId, 'cli_test');
    assert(u.appSecretMasked.includes('***'), 'masked');
  });

  await t('PUT /api/users 改密码（只能改自己）', async () => {
    // P0-1 修复后：只能改自己的用户，不能越权改他人
    // 先用 test_zs 登录
    const login = await req('POST', '/api/login', { username: 'test_zs', password: 'pw1' });
    eq(login.status, 200);
    const testToken = login.body.token;
    
    // 改自己的密码
    const r = await req('PUT', '/api/users', { username: 'test_zs', password: 'newpw' }, testToken);
    eq(r.status, 200);
    // 用新密码登录验证
    const l = await req('POST', '/api/login', { username: 'test_zs', password: 'newpw' });
    eq(l.status, 200);
    eq(l.body.ok, true);
  });

  await t('PUT /api/users 越权改他人 → 403', async () => {
    // P0-1 修复验证：default 用户尝试改 test_zs 应被拒绝
    const r = await req('PUT', '/api/users', { username: 'test_zs', password: 'hacked' }, token);
    eq(r.status, 403);
    eq(r.body.ok, false);
  });

  await t('DELETE /api/users 删用户', async () => {
    const r = await req('DELETE', '/api/users', { username: 'test_zs' }, token);
    eq(r.status, 200);
    const list = await req('GET', '/api/users', null, token);
    assert(!list.body.users.find((x) => x.username === 'test_zs'), 'deleted');
  });

  await t('重名增用户 → 400', async () => {
    await req('POST', '/api/users', { username: 'dup_u', password: 'p', appId: 'a', appSecret: 's' }, token);
    const r = await req('POST', '/api/users', { username: 'dup_u', password: 'p2', appId: 'b', appSecret: 's2' }, token);
    eq(r.status, 400);
    eq(r.body.ok, false);
    await req('DELETE', '/api/users', { username: 'dup_u' }, token);
  });

  console.log(`\n== 结果：${pass} 通过，${fail} 失败 ==`);
  server.close();
  // 清理测试 .secrets
  fs.rmSync(TEST_SECRETS, { recursive: true, force: true });
  process.exit(fail > 0 ? 1 : 0);
});