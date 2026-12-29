#!/usr/bin/env node
// 真实 HTTP 负向测试门禁：起临时鉴权服务，断言关键安全行为。
// 任何一项失败 → 非零退出；由 tools/selftest.sh 与 pack.sh --verify 调用。
import http from 'node:http';
import { startHttp } from '../scripts/bridge-lan.mjs';

const PORT = 19000 + (process.pid % 1000);
const TOKEN = 'TEST_TOKEN_OK';
const authTokens = new Map([[TOKEN, 'demo'], ['T_OTHER', 'other']]);
let passes = 0, fails = 0;
function check(name, cond, extra = '') {
  if (cond) { console.log(`  ✓ ${name}`); passes++; }
  else { console.log(`  ✗ ${name} ${extra}`); fails++; }
}
const H = {
  listAgents: () => [{ workspace: 'demo' }],
  listSessions: () => [], onWho: () => 'who',
  onRegister: (b) => ({ ok: true, stored: b.injectUrl }),
  onPull: async () => ({ text: 'secret', lease_token: 'lease_1_1' }),
  onSend: async () => ({ ok: true }), onInject: async () => ({ ok: true }),
  onAck: async () => ({ ok: true }),
  onAliasSave: async () => ({ ok: true }), onAliasRestore: async () => ({ ok: true, alias: 'a' }),
};
startHttp({ port: PORT, authTokens, handlers: H });

const base = `http://127.0.0.1:${PORT}`;
const req = async (method, path, body, token) => {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const r = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(3000) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

const cases = [
  ['无 token 访问 /agents → 401',            async () => (await req('GET', '/agents')).status === 401],
  ['错 token 访问 /agents → 403',            async () => (await req('GET', '/agents', null, 'WRONG')).status === 403],
  ['正确 token 访问 /agents → 200',          async () => (await req('GET', '/agents', null, TOKEN)).status === 200],
  ['token 越权 pull OTHER → 403',           async () => (await req('GET', '/pull?workspace=OTHER&wait=0', null, TOKEN)).status === 403],
  ['token 越权 register OTHER → 403',       async () => (await req('POST', '/register', { workspace: 'OTHER', injectUrl: 'http://10.0.0.1:8899/inject' }, TOKEN)).status === 403],
  ['token 越权 alias-save OTHER → 403',     async () => (await req('POST', '/alias-save', { workspace: 'OTHER', alias: 'x' }, TOKEN)).status === 403],
  ['token 越权 alias-restore OTHER → 403',  async () => (await req('GET', '/alias-restore?workspace=OTHER', null, TOKEN)).status === 403],
  ['token 越权 ack OTHER → 403',            async () => (await req('POST', '/ack', { workspace: 'OTHER', lease_token: 'l' }, TOKEN)).status === 403],
  ['本 workspace pull → 200',                async () => (await req('GET', '/pull?workspace=demo&wait=0', null, TOKEN)).status === 200],
  ['其它 token 访问 demo /agents → 200（仅列表）', async () => (await req('GET', '/agents', null, 'T_OTHER')).status === 200],
];
// '*' = 初始管理员 token：允许跨 workspace（负向测试另起一个服务验证）
const WPORT = PORT + 1;
startHttp({ port: WPORT, authTokens: new Map([['T_ADMIN', '*']]), handlers: H });
const wbase = `http://127.0.0.1:${WPORT}`;
const wreq = async (method, path, body, token) => {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const r = await fetch(wbase + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(3000) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
cases.push(
  ['通配管理员 token 可跨 workspace pull → 200', async () => (await wreq('GET', '/pull?workspace=OTHER&wait=0', null, 'T_ADMIN')).status === 200],
  ['通配管理员 token 仍需 Bearer → 401',       async () => (await wreq('GET', '/agents')).status === 401],
);
for (const [name, fn] of cases) {
  try { check(name, await fn()); }
  catch (e) { check(name, false, e.message); }
}
console.log(`结果: ${passes} 通过, ${fails} 失败`);
process.exit(fails ? 1 : 0);
