// PURPOSE web config UI for multi-user feishu bridge (login + user CRUD + apikey mask) | INPUT HTTP req | OUTPUT HTML/JSON | VERIFY node skills/feishu-bridge/scripts/web-config.test.mjs | FITS multi-user bridge round 1 (user self-service config) | SCOPE project-local
/**
 * Web 配置页 —— 飞书桥多用户升级第 1 轮
 *
 * 路由（挂在桥 HTTP server 上）：
 *   GET  /            → 配置页 HTML（未登录显示登录表单）
 *   POST /api/login   → {username,password} → {ok, token} 或 {ok:false,error}
 *   POST /api/logout  → 清 session
 *   GET  /api/users   → 列用户（apikey 脱敏）[需登录]
 *   POST /api/users   → 增用户 {username,password,appId,appSecret} [需登录]
 *   PUT  /api/users   → 改用户 {username,password?,appId?,appSecret?} [需登录]
 *   DELETE /api/users → 删用户 {username} [需登录]
 *
 * 安全：
 *   - 登录发随机 session token（内存 Map，24h 过期）
 *   - apikey 只让改不让看（GET 返回脱敏）
 *   - 所有 /api/users* 需登录
 */

import crypto from 'node:crypto';
import {
  authenticate, listUsers, addUser, updateUser, deleteUser, ensureDefaultUser,
} from './multi-user-store.mjs';

const SESSION_TTL_MS = 24 * 3600 * 1000; // 24h
const sessions = new Map(); // token → {username, expires}

// P0-1 修复：登录失败限速（同 IP 5 次失败 → 锁定 15 分钟）
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 分钟
const loginAttempts = new Map(); // ip → {count, lockedUntil}

function newSession(username) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { username, expires: Date.now() + SESSION_TTL_MS });
  return token;
}
function getSession(req) {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (s.expires < Date.now()) { sessions.delete(token); return null; }
  return s;
}
function cleanSessions() {
  const now = Date.now();
  for (const [t, s] of sessions) if (s.expires < now) sessions.delete(t);
  // ★ 审计中低补充：loginAttempts 原无过期清理 → 长期运行 Map 无限增长；顺带清掉超出锁定时窗的条目
  //   （语义变化：失败计数变成真·15分钟滑动窗口，比旧版“计数永不过期”更符合限速本意）
  for (const [ip, a] of loginAttempts) {
    const lastActive = Math.max(a.lockedUntil || 0, a.last || 0);
    if (now - lastActive > LOGIN_LOCKOUT_MS) loginAttempts.delete(ip);
  }
}
setInterval(cleanSessions, 3600 * 1000).unref();

// ── HTML 配置页（内联，零依赖）──
const HTML_PAGE = `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>飞书桥 · 多用户配置</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; background: #0f1419; color: #e7e9ea; padding: 24px; max-width: 720px; margin: 0 auto; }
  h1 { font-size: 20px; margin-bottom: 16px; color: #1d9bf0; }
  h2 { font-size: 16px; margin: 20px 0 10px; color: #71767b; }
  .card { background: #16181c; border: 1px solid #2f3336; border-radius: 12px; padding: 16px; margin-bottom: 16px; }
  label { display: block; font-size: 13px; color: #71767b; margin: 10px 0 4px; }
  input { width: 100%; padding: 10px; background: #0f1419; border: 1px solid #2f3336; border-radius: 8px; color: #e7e9ea; font-size: 14px; }
  input:focus { outline: none; border-color: #1d9bf0; }
  button { padding: 10px 16px; background: #1d9bf0; color: #fff; border: none; border-radius: 8px; font-size: 14px; cursor: pointer; margin-top: 12px; }
  button:hover { background: #1a8cd8; }
  button.danger { background: #f4212e; }
  button.danger:hover { background: #cV1b25; }
  .row { display: flex; gap: 8px; align-items: end; }
  .row > div { flex: 1; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid #2f3336; }
  th { color: #71767b; font-weight: normal; }
  .mask { font-family: monospace; color: #71767b; }
  .msg { padding: 10px; border-radius: 8px; margin: 10px 0; font-size: 13px; }
  .msg.ok { background: #00be6f22; color: #00be6f; border: 1px solid #00be6f44; }
  .msg.err { background: #f4212e22; color: #f4212e; border: 1px solid #f4212e44; }
  .hidden { display: none; }
  .topbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; }
  .user-tag { font-size: 13px; color: #71767b; }
  a { color: #1d9bf0; cursor: pointer; text-decoration: none; }
</style>
</head>
<body>
<div class="topbar">
  <h1>🌉 飞书桥 · 多用户配置</h1>
  <span class="user-tag" id="userTag"></span>
</div>

<!-- 登录表单 -->
<div class="card" id="loginCard">
  <h2>登录</h2>
  <div id="loginMsg"></div>
  <label>用户名</label>
  <input id="loginUser" placeholder="default" autocomplete="username">
  <label>密码</label>
  <input id="loginPass" type="password" placeholder="••••" autocomplete="current-password">
  <button onclick="doLogin()">登录</button>
  <p style="font-size:12px;color:#71767b;margin-top:10px">首次使用默认用户 <b>default</b> / 密码（见首次启动日志）</p>
</div>

<!-- 主配置区（登录后显示） -->
<div id="mainArea" class="hidden">
  <div class="card">
    <h2>已有用户</h2>
    <div id="userMsg"></div>
    <table id="userTable">
      <thead><tr><th>用户名</th><th>AppID</th><th>AppSecret</th><th>操作</th></tr></thead>
      <tbody id="userBody"></tbody>
    </table>
  </div>

  <div class="card">
    <h2>添加用户</h2>
    <div id="addMsg"></div>
    <div class="row">
      <div><label>用户名</label><input id="addName" placeholder="zhangsan"></div>
      <div><label>密码</label><input id="addPass" type="password" placeholder="登录密码"></div>
    </div>
    <div class="row">
      <div><label>飞书 AppID</label><input id="addAppId" placeholder="cli_xxxxxxxx"></div>
      <div><label>飞书 AppSecret</label><input id="addAppSecret" placeholder="只存不回显"></div>
    </div>
    <button onclick="doAdd()">添加用户</button>
  </div>

  <div class="card">
    <h2>修改当前用户凭据</h2>
    <div id="updMsg"></div>
    <label>新密码（留空不改）</label>
    <input id="updPass" type="password" placeholder="留空则不改">
    <label>新 AppID（留空不改）</label>
    <input id="updAppId" placeholder="留空则不改">
    <label>新 AppSecret（留空不改，只改不看）</label>
    <input id="updAppSecret" placeholder="留空则不改">
    <button onclick="doUpdate()">保存修改</button>
  </div>

  <button class="danger" onclick="doLogout()">退出登录</button>
</div>

<script>
let TOKEN = sessionStorage.getItem('mu_token') || '';
let ME = sessionStorage.getItem('mu_user') || '';

function $(id) { return document.getElementById(id); }
function msg(el, text, ok) { el.className = 'msg ' + (ok ? 'ok' : 'err'); el.textContent = text; }

async function api(path, opts = {}) {
  opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
  if (TOKEN) opts.headers['Authorization'] = 'Bearer ' + TOKEN;
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
}

async function doLogin() {
  const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ username: $('loginUser').value, password: $('loginPass').value }) });
  if (r.ok) {
    TOKEN = r.token; ME = r.user;
    sessionStorage.setItem('mu_token', TOKEN);
    sessionStorage.setItem('mu_user', ME);
    showMain();
  } else msg($('loginMsg'), r.error || '登录失败', false);
}

function showMain() {
  $('loginCard').classList.add('hidden');
  $('mainArea').classList.remove('hidden');
  $('userTag').textContent = '👤 ' + ME;
  loadUsers();
}

async function loadUsers() {
  const r = await api('/api/users');
  if (!r.ok) { if (r.status === 401) { doLogout(); return; } return; }
  const body = $('userBody');
  body.innerHTML = '';
  (r.users || []).forEach((u) => {
    const tr = document.createElement('tr');
    // ★ 审计 P1-1 修复：textContent/createElement 取代 innerHTML 拼接——username/appId/masked 均用户可控，
    //   旧代码直接拼进 HTML → 存储型 XSS；删除按钮改 addEventListener 直接传值，兼消 delUser('...') 二次注入
    const tdName = document.createElement('td'); tdName.textContent = u.username;
    const tdAppId = document.createElement('td'); tdAppId.textContent = u.appId || '-';
    const tdMask = document.createElement('td'); tdMask.className = 'mask'; tdMask.textContent = u.appSecretMasked;
    const tdAct = document.createElement('td');
    const del = document.createElement('a');
    del.textContent = '删除';
    del.addEventListener('click', () => delUser(u.username));
    tdAct.appendChild(del);
    tr.append(tdName, tdAppId, tdMask, tdAct);
    body.appendChild(tr);
  });
}

async function doAdd() {
  const r = await api('/api/users', { method: 'POST', body: JSON.stringify({ username: $('addName').value, password: $('addPass').value, appId: $('addAppId').value, appSecret: $('addAppSecret').value }) });
  if (r.ok) { msg($('addMsg'), '用户已添加 ✅', true); loadUsers(); }
  else msg($('addMsg'), r.error || '添加失败', false);
}

async function doUpdate() {
  const body = { username: ME };
  if ($('updPass').value) body.password = $('updPass').value;
  if ($('updAppId').value) body.appId = $('updAppId').value;
  if ($('updAppSecret').value) body.appSecret = $('updAppSecret').value;
  const r = await api('/api/users', { method: 'PUT', body: JSON.stringify(body) });
  if (r.ok) { msg($('updMsg'), '已保存 ✅', true); loadUsers(); }
  else msg($('updMsg'), r.error || '保存失败', false);
}

async function delUser(name) {
  if (!confirm('确认删除用户 ' + name + '？')) return;
  const r = await api('/api/users', { method: 'DELETE', body: JSON.stringify({ username: name }) });
  if (r.ok) { msg($('userMsg'), '已删除', true); loadUsers(); }
  else msg($('userMsg'), r.error || '删除失败', false);
}

function doLogout() {
  sessionStorage.removeItem('mu_token');
  sessionStorage.removeItem('mu_user');
  TOKEN = ''; ME = '';
  $('loginCard').classList.remove('hidden');
  $('mainArea').classList.add('hidden');
  $('userTag').textContent = '';
}

// 已登录则直接进主区
if (TOKEN && ME) { $('loginUser').value = ME; showMain(); }
</script>
</body>
</html>`;

// ── HTTP 路由处理（挂到桥 server）──
export function createConfigHandler() {
  ensureDefaultUser(); // 首次兜底 default 用户

  return async function handleConfig(req, res, url) {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    // ★ N-2 修复（RoundB前复核，M-2 补齐）：配置页自己的 body() 也要 4MB 上限——bridge-lan 的 BODY_MAX
    //   只覆盖它自己文件里的路由；旧代码无上限累加 → 5MB body 整个读进内存再当错误凭据处理（DoS 面仍在）
    const BODY_MAX = 4 * 1024 * 1024;
    // ★ RST 竞态修复：超限不再提前 return（for-await 提前退出 → 销毁流 → 客户端还在写 → ECONNRESET，实测炸测试进程）；
    //   改为「继续读完但不累积」（内存仍封顶 4MB），流结束后再回 413，干净收尾
    const body = async () => { let s = ''; let n = 0; let tooBig = false; for await (const c of req) { n += c.length; if (tooBig) continue; if (n > BODY_MAX) { tooBig = true; continue; } s += c; } if (tooBig) { json(413, { ok: false, error: 'payload too large (>4MB)' }); return null; } try { return JSON.parse(s || '{}'); } catch { return {}; } };

    // GET / → 配置页 HTML
    if (url.pathname === '/' && req.method === 'GET') {
      // ★ 审计 P1-1 修复：CSP——单文件页保留 inline script/style，但禁外部连接/图像信标/iframe/表单外发/base 注入；
      //   即使有 XSS 漏网也外传不了数据（connect-src 仅同源），frame-ancestors 防点击劫持
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
      });
      return res.end(HTML_PAGE);
    }

    // POST /api/login（P0-1 修复：加失败限速）
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const ip = req.socket.remoteAddress || 'unknown';
      const now = Date.now();
      
      // 检查是否被锁定
      const attempt = loginAttempts.get(ip);
      if (attempt && attempt.lockedUntil && now < attempt.lockedUntil) {
        const remainMin = Math.ceil((attempt.lockedUntil - now) / 60000);
        return json(429, { ok: false, error: `尝试次数过多，请 ${remainMin} 分钟后再试` });
      }
      
      const b = await body();
      if (!b) return; // ★ N-2：body 超限 → 413 已由 body() 写出
      const r = authenticate(b.username || 'default', b.password || '');
      
      if (!r.ok) {
        // 记录失败
        const a = loginAttempts.get(ip) || { count: 0, lockedUntil: null, last: 0 };
        a.count++;
        a.last = now; // ★ 审计中低补充：记最近失败时刻，供 cleanSessions 过期清理
        if (a.count >= LOGIN_MAX_ATTEMPTS) {
          a.lockedUntil = now + LOGIN_LOCKOUT_MS;
          a.count = 0; // 重置计数
        }
        loginAttempts.set(ip, a);
        return json(401, { ok: false, error: r.error });
      }
      
      // 登录成功，清除失败记录
      loginAttempts.delete(ip);
      const token = newSession(r.user.username);
      return json(200, { ok: true, token, user: r.user.username });
    }

    // POST /api/logout
    if (url.pathname === '/api/logout' && req.method === 'POST') {
      const s = getSession(req);
      if (s) sessions.delete(req.headers['authorization'].slice(7));
      return json(200, { ok: true });
    }

    // 以下需登录
    const sess = getSession(req);
    if (!sess) return json(401, { ok: false, error: '未登录' });

    // GET /api/users → 列用户（脱敏）
    if (url.pathname === '/api/users' && req.method === 'GET') {
      return json(200, { ok: true, users: listUsers() });
    }

    // POST /api/users → 增用户
    if (url.pathname === '/api/users' && req.method === 'POST') {
      const b = await body();
      if (!b) return; // ★ N-2：body 超限 → 413 已由 body() 写出
      try {
        addUser(b.username, b.password, b.appId, b.appSecret, b);
        return json(200, { ok: true });
      } catch (e) { return json(400, { ok: false, error: e.message }); }
    }

    // PUT /api/users → 改用户（安全修复：校验归属，只能改自己）
    if (url.pathname === '/api/users' && req.method === 'PUT') {
      const b = await body();
      if (!b) return; // ★ N-2：body 超限 → 413 已由 body() 写出
      // P0-1 修复：校验只能改自己的用户，不能越权改他人
      if (b.username !== sess.username) {
        return json(403, { ok: false, error: '无权修改其他用户' });
      }
      try {
        updateUser(b.username, b);
        return json(200, { ok: true });
      } catch (e) { return json(400, { ok: false, error: e.message }); }
    }

    // DELETE /api/users → 删用户
    if (url.pathname === '/api/users' && req.method === 'DELETE') {
      const b = await body();
      if (!b) return; // ★ N-2：body 超限 → 413 已由 body() 写出
      // ★ N-1 修复（RoundB前复核）：DELETE 同样校验归属——旧代码无校验，任何登录用户可删任意用户（与 PUT 的 403 不对称，水平越权面）
      if (b.username !== sess.username) {
        return json(403, { ok: false, error: '无权删除其他用户' });
      }
      try {
        deleteUser(b.username);
        return json(200, { ok: true });
      } catch (e) { return json(400, { ok: false, error: e.message }); }
    }

    // 未匹配任何配置页路由 → 返回 false，让 bridge-lan 继续走它的 404
    // （配置页只接管 / 和 /api/login|logout|users，其余路由不碰）
    return false;
  };
}