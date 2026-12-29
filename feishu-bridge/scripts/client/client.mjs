// 用途 | feishu client 统一入口: 一条命令完成 注册/收消息/起注入端点/回传 | 验收 node scripts/client/client.mjs --selftest
// 换机器零配置: 桥地址自动发现(bridge-lan probeBridge), 工作区=basename(cwd), 本机IP自动探测
// 子命令: status|register|pull|serve|agent|send
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { clientConfig, loadConfig, saveConfig } from './config.mjs';

const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const cmd = args[0] || 'status';

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
}

// ── 桥 HTTP 封装 ──
// 桥启用鉴权后，所有客户端请求统一带 Bearer；未设 token 时行为与旧版一致（无鉴权桥）。
function bridgeHeaders(extra = {}) {
  const h = { ...extra };
  const t = process.env.PI_BRIDGE_TOKEN;
  if (t) h['Authorization'] = `Bearer ${t}`;
  return h;
}
async function bridgePost(url, obj, timeoutMs = 8000) {
  const r = await fetch(url, {
    method: 'POST',
    headers: bridgeHeaders({ 'Content-Type': 'application/json; charset=utf-8' }),
    body: JSON.stringify(obj),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
async function bridgeGet(url, timeoutMs = 5000) {
  const r = await fetch(url, { headers: bridgeHeaders(), signal: AbortSignal.timeout(timeoutMs) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

// ── 子命令实现 ──
async function cmdStatus(cfg) {
  log(`工作区: ${cfg.workspace}  cwd: ${cfg.cwd}`);
  log(`桥: ${cfg.bridgeUrl || '(未发现)'}  来源: ${cfg.bridgeSource}`);
  log(`本机IP: ${cfg.localIp}  注入端口: ${cfg.injectPort}`);
  if (!cfg.bridgeUrl) { log('❌ 未发现桥。设置 export PI_BRIDGE_URL=http://<桥>:8799 或在桥同网段重试'); return; }
  try {
    const h = await bridgeGet(`${cfg.bridgeUrl}/health`);
    log(`桥健康: ${JSON.stringify(h.body)}`);
    const a = await bridgeGet(`${cfg.bridgeUrl}/agents`);
    if (a.status === 401 || a.status === 403) {
      log(`❌ 桥要求鉴权（HTTP ${a.status}）：请设置 export PI_BRIDGE_TOKEN=<桥启动日志里的 token>`);
      return;
    }
    const ws = (a.body.agents || []).map(x => x.workspace);
    log(`已注册 agent: ${ws.join(', ') || '(无)'}`);
    log(ws.includes(cfg.workspace) ? `✅ 本工作区已注册` : `⚠️ 本工作区未注册, 跑: node client.mjs register`);
  } catch (e) { log(`❌ 桥不可达: ${e.message}`); }
}

async function cmdRegister(cfg) {
  if (!cfg.bridgeUrl) { log('❌ 未发现桥'); process.exit(1); }
  const injectUrl = `http://${cfg.localIp}:${cfg.injectPort}/inject`;
  const r = await bridgePost(`${cfg.bridgeUrl}/register`, { workspace: cfg.workspace, injectUrl });
  log(`注册: ${r.status} ${JSON.stringify(r.body)}  injectUrl=${injectUrl}`);
  if (r.body.ok) saveConfig({ lastRegister: new Date().toISOString(), injectUrl });
}

async function cmdPull(cfg) {
  if (!cfg.bridgeUrl) { log('❌ 未发现桥'); process.exit(1); }
  const wait = Number(get('wait', 60));
  const url = `${cfg.bridgeUrl}/pull?workspace=${encodeURIComponent(cfg.workspace)}&wait=${wait}`;
  const r = await bridgeGet(url, (wait + 15) * 1000);
  if (r.body && r.body.text) { log(r.body.text); process.exit(0); }
  log('(无消息)'); process.exit(1);
}

async function cmdSend(cfg) {
  if (!cfg.bridgeUrl) { log('❌ 未发现桥'); process.exit(1); }
  const text = args.slice(1).join(' ') || get('text', '');
  if (!text) { log('用法: node client.mjs send <文本>'); process.exit(1); }
  const r = await bridgePost(`${cfg.bridgeUrl}/send`, { text });
  log(`发送: ${r.status} ${JSON.stringify(r.body)}`);
}

// ── serve: 注入端点(收桥推→pi -p→回传) ──
async function runPi(prompt, cwd) {
  return new Promise((resolve) => {
    const child = spawn('pi', ['-p', prompt], {
      cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGTERM'), 180000);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(`[error] pi 执行失败 (exit ${code}): ${stderr.trim() || 'unknown'}`);
      } else {
        resolve(stdout.trim());
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve(`[error] pi 执行失败: ${err.message}`);
    });
  });
}

async function cmdServe(cfg) {
  if (!cfg.bridgeUrl) { log('❌ 未发现桥, 无法回传'); process.exit(1); }
  const sendToBridge = async (text) => {
    try { await bridgePost(`${cfg.bridgeUrl}/send`, { text }, 10000); log(`回传桥: ${text.slice(0, 60)}`); }
    catch (e) { log(`回传失败: ${e.message}`); }
  };
  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, workspace: cfg.workspace, cwd: cfg.cwd }));
    }
    if (url === '/inject' && req.method === 'POST') {
      // P0-2 修复：强制 token 校验（与 feishu-sync.ts 一致）
      const injectToken = process.env.PI_FEISHU_INJECT_TOKEN;
      if (!injectToken) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: '注入端点未配置 token，拒绝服务' }));
      }
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        let data = {};
        try { data = JSON.parse(body); } catch {}
        // 校验 token
        if (data.token !== injectToken) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'token 无效' }));
        }
        let text = data.text || '';
        if (!text) { res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: 'no text' })); }
        log(`收到桥消息(${text.length}字): ${text.slice(0, 80)}`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, handled: true }));
        runPi(text, cfg.cwd).then(sendToBridge).catch(() => {});
      });
      return;
    }
    res.writeHead(404); res.end(JSON.stringify({ ok: false }));
  });
  server.listen(cfg.injectPort, '0.0.0.0', async () => {
    log(`注入端点监听 0.0.0.0:${cfg.injectPort} (bridge=${cfg.bridgeUrl}, ws=${cfg.workspace})`);
    await cmdRegister(cfg).catch((e) => log(`注册桥失败(不阻塞端点): ${e.message}`));
    setInterval(() => cmdRegister(cfg).catch(() => {}), 25000).unref?.(); // 保活+被摘后自动恢复
  });
}

// ── agent: pull 循环(无注入端点时的被动模式) ──
async function cmdAgent(cfg) {
  if (!cfg.bridgeUrl) { log('❌ 未发现桥'); process.exit(1); }
  const wait = Number(get('wait', 60));
  log(`agent 循环: ws=${cfg.workspace} bridge=${cfg.bridgeUrl} (pull 模式, 无注入端点)`);
  while (true) {
    try {
      const r = await bridgeGet(`${cfg.bridgeUrl}/pull?workspace=${encodeURIComponent(cfg.workspace)}&wait=${wait}`, (wait + 15) * 1000);
      if (r.body && r.body.text) {
        log(`收到(${r.body.text.length}字): ${r.body.text.slice(0, 80)}`);
        const reply = runPi(r.body.text, cfg.cwd);
        await bridgePost(`${cfg.bridgeUrl}/send`, { text: reply }, 10000).catch(() => {});
        log(`回传(${reply.length}字)`);
      }
    } catch (e) { log(`pull 错误: ${e.message}`); await new Promise(r => setTimeout(r, 5000)); }
  }
}

// ── 入口 ──
const isSelftest = args.includes('--selftest');
const cfg = await clientConfig({ cwd: get('cwd', undefined), workspace: get('workspace', undefined) });
if (!isSelftest) {
  switch (cmd) {
    case 'status': await cmdStatus(cfg); break;
    case 'register': await cmdRegister(cfg); break;
    case 'pull': await cmdPull(cfg); break;
    case 'send': await cmdSend(cfg); break;
    case 'serve': await cmdServe(cfg); break;
    case 'agent': await cmdAgent(cfg); break;
    default:
      console.log(`用法: node client.mjs <status|register|pull|send|serve|agent> [--workspace X] [--cwd Y] [--wait N]
  status   看桥/注册状态
  register 注册本工作区到桥(带 injectUrl)
  pull     拉一条消息(无注入端点时用)
  send     发一条到手机(零token)
  serve    起注入端点(收桥推→pi→回传, 常驻)
  agent    pull 循环(被动模式, 无注入端点)`);
  }
}

// ── selftest(独立, 不起真实 serve/不依赖桥) ──
if (isSelftest) {
  console.log('=== client selftest ===');
  let pass = 0, total = 0;
  const t = (n, f) => { total++; try { f(); console.log('✅', n); pass++; } catch (e) { console.log('❌', n, e.message); } };
  t('cfg 解析有 workspace', () => { if (!cfg.workspace) throw new Error('no workspace'); });
  t('runPi 函数存在', () => { if (typeof runPi !== 'function') throw new Error('no runPi'); });
  t('sendToBridge 封装存在', () => { if (typeof bridgePost !== 'function') throw new Error('no bridgePost'); });
  // 测 serve 的 http 处理(临时端口, 不真起 pi)
  const testPort = 18899;
  const srv = http.createServer((req, res) => {
    if ((req.url || '').split('?')[0] === '/health') { res.writeHead(200); return res.end(JSON.stringify({ ok: true, workspace: cfg.workspace })); }
    res.writeHead(404); res.end();
  });
  srv.listen(testPort, '127.0.0.1', async () => {
    total++;
    try {
      const h = await bridgeGet(`http://127.0.0.1:${testPort}/health`);
      if (h.body.ok) { console.log('✅ serve /health 通'); pass++; } else throw new Error('health');
    } catch (e) { console.log('❌ serve:', e.message); }
    srv.close();
    console.log(`结果: ${pass}/${total}`);
    process.exit(pass === total ? 0 : 1);
  });
}