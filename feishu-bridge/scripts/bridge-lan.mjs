// bridge-lan —— 局域网唯一桥的发现层（UDP 广播 + HTTP 接口）
//
// 规则：**一个局域网只允许一个桥**。
//   启动时先广播问一句"有人吗"；有人应答 → 说明已有桥 → 本机不再起（除非 --force）。
//   没有应答 → 起 HTTP(默认 8799) 并开始应答别人的广播。
//
// 任何 agent（pi / codebuddy / 别的）都能用两种方式接：
//   ① push：POST /register {workspace, injectUrl, token} → 桥收到飞书消息就推到 injectUrl
//   ② pull：GET /pull?workspace=X&wait=60 → 长轮询取一条（适合没有注入端点的 agent）
import dgram from 'node:dgram';
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DISCOVERY_PORT = Number(process.env.PI_BRIDGE_DISCOVERY_PORT || 8798);
export const HTTP_PORT = Number(process.env.PI_BRIDGE_HTTP_PORT || 8799);
export const SERVICE = 'pi-feishu-bridge';
const MAGIC = 'PI_BRIDGE_DISCOVER';

/** 广播一次，问"谁已经是桥"。返回第一个应答 {name, port, agents} 或 null。 */
/** 子网广播地址（按网卡 IP+mask 算）；255.255.255.255 在 Windows 上经常发不出去 */
export function subnetBroadcasts() {
  const out = new Set(['255.255.255.255']);
  try {
    for (const list of Object.values(os.networkInterfaces() || {})) {
      for (const a of list || []) {
        if (!a || a.family !== 'IPv4' || a.internal || !a.netmask) continue;
        const ip = a.address.split('.').map(Number);
        const mask = a.netmask.split('.').map(Number);
        if (ip.length !== 4 || mask.length !== 4) continue;
        out.add(ip.map((n, i) => ((n & mask[i]) | (~mask[i] & 255)) & 255).join('.'));
      }
    }
  } catch { /* 拿不到就只用有限广播 */ }
  return [...out];
}

export function probeBridge({ timeoutMs = 700 } = {}) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { sock.close(); } catch {}
      resolve(v);
    };
    sock.on('message', (buf) => {
      try {
        const m = JSON.parse(String(buf));
        if (m && m.service === SERVICE && m.reply) finish(m);
      } catch {}
    });
    sock.on('error', () => finish(null));
    sock.bind(() => {
      try { sock.setBroadcast(true); } catch {}
      const msg = Buffer.from(JSON.stringify({ magic: MAGIC, service: SERVICE }));
      // ★ 255.255.255.255 是"有限广播"，Windows 上常常出不了网卡（实测探不到桥 ✗）
      //   → 再按每张网卡的 mask 算子网广播（如 192.168.x.255），才真能跨机发现
      for (const ip of subnetBroadcasts()) sock.send(msg, 0, msg.length, DISCOVERY_PORT, ip, () => {});
      // 也发给本机回环，避免同机多进程互相看不见
      sock.send(msg, 0, msg.length, DISCOVERY_PORT, '127.0.0.1', () => {});
    });
    setTimeout(() => finish(null), timeoutMs);
  });
}

/** 起发现应答器：收到广播就回"这里已经有桥了"。 */
/**
 * 会话别名匹配（`@skills.pdf` / `@pdf` 都能点到那个会话）
 *
 * 别名约定（2026-12 起）：`<workspace>.<session>`，例如：
 *   skills.pdf    ← cwd 叫 skills，会话名叫 pdf（pi 里 `/name pdf`）
 *   skills.a1b2   ← 没起名时用 pid 后四位兜底
 *
 * 匹配顺序（先精确后模糊，全都不中返回 null，绝不到处乱发 ✗）：
 *   1) alias 精确等于输入
 *   2) alias 去掉 `<workspace>.` 前缀后等于输入（@pdf → skills.pdf）
 *   3) `<workspace>.<输入>` 形式拼出来的 alias 命中（输入 skills.pdf 而 alias 只存了 pdf 时）
 *   4) workspace 名包含输入（同工作区多个会话时取心跳最新的）
 *   5) cwd 包含输入
 */
export function matchSession(sessions, pat) {
  const p = String(pat || '').trim().toLowerCase();
  if (!p || !Array.isArray(sessions) || !sessions.length) return null;
  const aliasOf = (s) => String(s.alias || '').toLowerCase();
  const wsOf = (s) => String(s.workspace || '').toLowerCase();

  // 1) 精确
  let hit = sessions.find((s) => aliasOf(s) === p);
  if (hit) return hit;
  // ★ 1.5) 端口精确匹配（2026-12-28 撞名场景区分）：@temp:8901 / @temp.8901 → 按端口定位
  //   同名 workspace 多机器时，用户加端口精确指定（端口唯一）；免打扰——不主动询问
  const portMatch = p.match(/^([a-z0-9_\-]+)[.:](\d+)$/);
  if (portMatch) {
    const [, wsPart, portPart] = portMatch;
    // ★ B-9 修复：子串匹配误命中（:890 匹中 :8900；ws 子串 temp→template）→ 改精确匹配
    hit = sessions.find((s) => {
      const url = String(s.injectUrl || '');
      const pm = url.match(/:(\d+)(?=\/|$)/);
      return (wsOf(s) === wsPart || aliasOf(s) === wsPart) && !!pm && pm[1] === portPart;
    });
    if (hit) return hit;
  }
  // 2) 去掉 workspace 前缀后等于输入（@pdf → skills.pdf）
  hit = sessions.find((s) => {
    const a = aliasOf(s);
    const w = wsOf(s);
    return a && w && a.startsWith(`${w}.`) && a.slice(w.length + 1) === p;
  });
  if (hit) return hit;
  // 3) workspace + '.' + 输入（输入写成 skills.pdf，而 alias 只存了 pdf）
  hit = sessions.find((s) => {
    const w = wsOf(s);
    return w && aliasOf(s) === p.slice(w.length + 1) && p.startsWith(`${w}.`);
  });
  if (hit) return hit;
  // 4) workspace 包含（多个同工作区会话时取心跳最新 —— sessions 已按 beat 倒序）
  hit = sessions.find((s) => wsOf(s).includes(p));
  if (hit) return hit;
  // 5) cwd 包含
  return sessions.find((s) => String(s.cwd || '').toLowerCase().includes(p)) || null;
}

/** 生成别名：`<workspace>.<session>`（session 为空时用 pid 兜底） */
export function composeAlias(workspace, session, pid) {
  const ws = String(workspace || '').trim();
  let name = String(session || '').trim();
  if (!name) name = pid ? String(pid).slice(-4) : 'x';
  name = name.replace(/\s+/g, '-').replace(/[^\w\u4e00-\u9fa5.-]/g, '').slice(0, 32);
  return ws ? `${ws}.${name}` : name;
}

/** 取本机局域网 IPv4(发现响应带 IP 用, 换机器时 client 不用猜) */
function localLanIp() {
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const a of list || []) {
      if (!a || a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address;
      if (/^(172\.(1[6-9]|2\d|3[01])\.|192\.168\.|10\.)/.test(ip)) return ip;
    }
  }
  return '';
}

export function startDiscoveryResponder({ name = os.hostname(), port = HTTP_PORT, agents = () => 0, bridgeKeyPub = null } = {}) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('message', (buf, rinfo) => {
    try {
      const m = JSON.parse(String(buf));
      if (m?.magic !== MAGIC) return;
      // ★ Round B.2 (H-1, 2026-12-30 用户拍板): 发现应答不再广播共享 token——
      //   局域网明文 token = 任意设备可冒充任意 workspace（master token 泄漏面）。
      //   身份已迁移到注册签名（reg-v1, A.8+）+ 指纹 Bearer；应答只保留位置信息 + 桥身份公钥（TOFU）。
      const reply = Buffer.from(JSON.stringify({ service: SERVICE, reply: true, name, port, ip: localLanIp(), agents: agents(), ts: Date.now(), bridgeKey: bridgeKeyPub || undefined }));
      sock.send(reply, 0, reply.length, rinfo.port, rinfo.address, () => {});
    } catch {}
  });
  let udpState = { ok: false, port: DISCOVERY_PORT, error: null };
  sock.on('error', (e) => {
    udpState = { ok: false, port: DISCOVERY_PORT, error: e.code || e.message };
    // 以前这里是空的：绑定失败（EADDRINUSE/权限/防火墙）完全静默 → 别机永远"探不到"✗
    console.error(`[bridge-lan] UDP 发现绑定失败 ${DISCOVERY_PORT}: ${e.code || e.message}`);
  });
  sock.bind(DISCOVERY_PORT, () => {
    try { sock.setBroadcast(true); } catch {}
    udpState = { ok: true, port: DISCOVERY_PORT, error: null };
  });
  sock.state = () => udpState;
  // ★ Round B.2 (H-1): setToken 移除——发现应答不再广播 token（身份走注册签名 reg-v1）
  return sock;
}

/** ★ 2026-12-30 审计修复 P1：混合加密共用函数（AES-256-GCM 消息体 + RSA 包 AES 密钥）
 *  RSA-OAEP-SHA256 单次只能加密 ≤190 字节，直接加密长消息必炸 0308010C。
 *  格式：base64( encKey(256B) || iv(12B) || gcmTag(16B) || ciphertext )
 *  客户端（feishu-sync.ts /inject）用对应私钥解密。 */
export function hybridEncrypt(publicKeyPem, payloadJson) {
  const aesKey = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const ct = Buffer.concat([cipher.update(payloadJson, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const encKey = crypto.publicEncrypt(
    { key: publicKeyPem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    aesKey
  );
  return Buffer.concat([encKey, iv, tag, ct]).toString('base64');
}

/** ★ Round B Step1/2（2026-12-30 用户拍板「两步都做」）：签名规范串 + 签/验（桥侧）。
 *  client（feishu-sync.ts A.7）有同构字面量，sig-test.mjs 黄金锁两边防漂移。
 *  ts 窗口默认 ±24h：容 157 已知 8h 时钟偏移（时钟修好+全量滚动后可收紧到 300s）；
 *  防重放靠 seen-签名缓存（p2pSeen / client injectSeen），ts 窗口只负责圈定旧签名上界。 */
export const SIG_TS_WINDOW_MS = Number(process.env.PI_SIG_TS_WINDOW_MS) || 24 * 3600 * 1000;
export function p2pCanonical(fromWs, toWs, text, ts) { return `pi2p-v1\n${fromWs}\n${toWs}\n${text}\n${ts}`; }
export function injectCanonical(ts, encrypted, text = '') { return `inject-v1\n${ts}\n${encrypted}\n${text}`; }
// ★ Round B.2 (H-2): 注册签名规范串——client 用 workspace SSH 私钥签，桥按端点绑定公钥验
export function regCanonical(ws, injectUrl, ts) { return `reg-v1\n${ws}\n${injectUrl}\n${ts}`; }
export function signCanonical(privateKey, canonical) {
  const s = crypto.createSign('RSA-SHA256');
  s.update(canonical, 'utf8');
  return s.sign(privateKey).toString('base64');
}
export function verifyCanonical(publicKeyPem, canonical, sigB64) {
  try {
    const v = crypto.createVerify('RSA-SHA256');
    v.update(canonical, 'utf8');
    return v.verify(publicKeyPem, String(sigB64 || ''), 'base64');
  } catch { return false; }
}

/**
 * 起 HTTP 接口。
 *   handlers: { onRegister, onPull, onSend, onInject, stats }
 *   authTokens: Map<token, workspace> 或 null（null=不鉴权，仅供测试）
 */
export function startHttp({ port = HTTP_PORT, handlers = {}, authTokens = null, lanAgents = null, bridgeKey = null, lanInboxPush = null, imageDir = null } = {}) {
  // ★ B-16(c)-3：/pull 按来源 IP 并发计数（srcIp → n），超限 429——必须在 startHttp 层（每桥一份）；
  //   放进 per-request handler 会每请求新建 Map → 计数永不累积（2026-12-30 实测踩过）
  const pullConcurrent = new Map();
  // ★ Round B Step1：/pi-to-pi 重放缓存（sig → 过期时刻）；startHttp 层=每桥一份，同 pullConcurrent 理由
  const p2pSeen = new Map();
  // ★ Round B.2: /register 签名重放缓存（sig → 过期时刻），同 p2pSeen 结构
  const regSeen = new Map();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    // ★ 2026-12-30 审计 M-2：请求体上限 4MB（旧代码无上限累加 → 内存耗尽 DoS）；超限返 null，调用点已加 `if (!b) return;` 守卫
    // ★ RST 竞态修复：超限不提前 return（销毁流 → 客户端还在写 → ECONNRESET），改为读完不累积，流结束后再回 413
    const BODY_MAX = 4 * 1024 * 1024;
    const body = async () => {
      let s = '';
      let n = 0;
      let tooBig = false;
      for await (const c of req) {
        n += c.length;
        if (tooBig) continue;
        if (n > BODY_MAX) { tooBig = true; continue; }
        s += c;
      }
      if (tooBig) {
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'payload too large (>4MB)' }));
        return null;
      }
      try { return JSON.parse(s || '{}'); } catch { return {}; }
    };

    // ★ 统一鉴权中间件（BUG-03 修复）
    const requireAuth = (workspaceHint = null) => {
      if (!authTokens) return true; // null=不鉴权模式
      const authHeader = req.headers['authorization'] || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
      if (!token) {
        json(401, { error: 'missing Authorization: Bearer <token>' });
        return false;
      }
      // 验证 token
      if (authTokens instanceof Map) {
        const ws = authTokens.get(token);
        if (!ws) {
          json(403, { error: 'invalid token' });
          return false;
        }
        // 如果指定了 workspaceHint，验证匹配；'*' = 初始管理员 token，可访问所有 workspace
        if (workspaceHint && ws !== '*' && ws !== workspaceHint) {
          json(403, { error: 'token workspace mismatch' });
          return false;
        }
        req.workspace = ws; // 挂载到 request 供后续使用
        return true;
      }
      // 简单模式：所有请求共用一个 token
      // ★ 2026-12-30 审计低-3：常量时间比较（防时序侧信道）
      const ta = Buffer.from(String(token));
      const tb = Buffer.from(String(authTokens));
      if (ta.length !== tb.length || !crypto.timingSafeEqual(ta, tb)) {
        json(403, { error: 'invalid token' });
        return false;
      }
      return true;
    };

    if (url.pathname === '/health') {
      // ★ 2026-12-30 审计 M-4：只回最少字段（旧代码泄露 agents/inbox/discovery 细节 → 侦察面）；详情走鉴权后的 /agents
      // ★ R-2 修复：保留粗粒度 agent 计数（排障文档依赖「/health 看 agents 数」），不含明细
      const _st = handlers.stats ? handlers.stats() : {};
      return json(200, { service: SERVICE, status: 'ok', role: 'bridge', port, agents: _st.agents || 0 });
    }
    // ★ 2026-12-30 自主升级通道：client 直接 curl 桥拿最新客户端包/单文件，
    //   无需 SSH、无需人手拷贝（协作会话自己就能完成滚动更新）。
    //   包内全是客户端代码（无密钥，本就要开源）→ 与 /health 一样公开；白名单路由，无遍历面。
    if (url.pathname === '/client-package.tar.gz' || url.pathname === '/client/feishu-sync.ts') {
      // ★ B-1 修复：仓库布局（scripts 在 scripts/ 下）与平铺部署（脚本在包根）都兼容——
      //   旧代码只试 ROOT=scripts上级 → 平铺部署 404
      const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
      const roots = [path.resolve(SCRIPT_DIR, '..'), SCRIPT_DIR];
      const rels = url.pathname === '/client-package.tar.gz'
        ? ['client-package.tar.gz']
        : [path.join('extensions', 'feishu-sync.ts'), 'feishu-sync.ts'];
      let buf = null;
      for (const root of roots) {
        for (const rel of rels) {
          const abs = path.join(root, rel);
          if (!abs.startsWith(root + path.sep)) continue;   // rels 是白名单常量，遍历防线仅存档形
          try { buf = fs.readFileSync(abs); break; } catch {}
        }
        if (buf) break;
      }
      if (!buf) return json(404, { error: 'not found（仓库布局需把 client-package.tar.gz 放在技能根；平铺布局自动定位 feishu-sync.ts）' });
      res.writeHead(200, {
        'Content-Type': url.pathname.endsWith('.ts') ? 'text/plain; charset=utf-8' : 'application/gzip',
        'Content-Length': buf.length,
      });
      return res.end(buf);
    }
    if (url.pathname === '/who') {
      // ★ 2026-12-30 审计 M-4：/who 返回全部 workspace/别名/injectUrl 明细 → 纳入鉴权
      if (!requireAuth()) return;
      // 排障用：把「手机发 /who 会看到的文本」直接拿出来（不依赖飞书）
      return json(200, { ok: true, text: handlers.onWho ? handlers.onWho() : '(未接线)' });
    }
    if (url.pathname === '/agents') {
      if (!requireAuth()) return;
      return json(200, { agents: handlers.listAgents ? handlers.listAgents() : [] });
    }
    // ★ /sessions：让**任何本机进程（含 agent 沙箱）**都能查到"会话叫什么"
    //   沙箱读不到 ~/.pi，但能连 localhost → 这是让 agent 自助的唯一通路 ✓
    if (url.pathname === '/sessions') {
      if (!requireAuth()) return;
      const list = handlers.listSessions ? handlers.listSessions() : [];
      return json(200, { sessions: list, count: list.length });
    }
    // ★ 2026-12-30 新增：pi-to-pi 消息路由（通过桥中转）
    if (url.pathname === '/pi-to-pi' && req.method === 'POST') {
      const b = await body(); if (!b) return;
      // ★ 2026-12-30 审计修复 P0：lanAgents 未注入时明确报错，
      //   旧代码直接引用未定义变量 → ReferenceError → unhandledRejection → 请求挂死（协作超时真根因）
      if (!lanAgents) return json(501, { error: 'pi-to-pi not wired: lanAgents not provided to startHttp' });
      
      // ★ 2026-12-30 修复：验证发送方身份（不仅仅是认证）
      //   原来 requireAuth(b.from_workspace) 只验证是否认证，不验证是否真的是该 workspace
      //   现在验证：发送方的 SSH 公钥指纹必须与注册的 workspace 匹配
      const fromWs = String(b.from_workspace || '');
      const toWs = String(b.to_workspace || '');
      const text = String(b.text || '').slice(0, 20000);
      
      if (!fromWs || !toWs || !text) {
        return json(400, { error: 'need {from_workspace, to_workspace, text}' });
      }
      
      // 验证发送方身份：检查 from_ws 是否已注册，且发送方的 token 匹配
      let senderAgent = null;
      for (const [ipPort, v] of lanAgents) {
        if (String(v.workspace || '').toLowerCase() === fromWs.toLowerCase()) {
          senderAgent = v;
          break;
        }
      }
      
      if (!senderAgent) {
        return json(403, { error: `sender workspace '${fromWs}' not registered` });
      }
      
      // ★ Round B Step1（P0-2 冒充杀，用户拍板 2026-12-30「两步都做」）：发件人签名严格验证，无宽限。
      //   旧代码只查「from_ws 已注册」+ Bearer（'*' 管理员 token 经 UDP 广播人人可取）→
      //   局域网任意主机可冒充任意 workspace 发起协作。现在必须用注册 SSH 私钥签规范串。
      //   （旧注释「实际应该用 SSH 公钥签名验证…简化处理」——正是此刻兑现）
      const p2pSig = String(b.sig || '');
      const p2pTs = Number(b.ts || 0);
      let p2pSigVerified = false; // ★ Round B.2: 验签通过标记（决定下方是否跳过 Bearer）
      // ★ PI_P2P_GRACE：临时引导开关（默认严格/无宽限）。仅用于 A.6→A.7 client 滚动升级窗口：
      //   179 机无 SSH，升级通道只有 pi-to-pi 任务本身——安全修复切断自身升级路径（bootstrap 鸡生蛋）。
      //   全部 client 到 A.7 后必须移除该 env 重启桥；每次放行都打警告日志，便于事后审计发现忘关。
      const p2pGrace = process.env.PI_P2P_GRACE === '1';
      if (!p2pSig || !Number.isFinite(p2pTs) || p2pTs <= 0) {
        if (!p2pGrace) {
          return json(401, { error: 'pi-to-pi requires sender signature (A.7+): {sig, ts} = RSA-SHA256 sign pi2p-v1 canonical with workspace SSH private key — client needs upgrade' });
        }
        console.error(`[bridge-lan] ⚠️ PI_P2P_GRACE=1 放行无签名 pi-to-pi from=${fromWs} to=${toWs} — A.7 滚动完成后移除该 env`);
      } else {
        const p2pNow = Date.now();
        if (Math.abs(p2pNow - p2pTs) > SIG_TS_WINDOW_MS) {
          return json(403, { error: `pi-to-pi signature ts out of window (skew ${Math.round((p2pNow - p2pTs) / 1000)}s) — check sender clock or PI_SIG_TS_WINDOW_MS` });
        }
        if (p2pSeen.has(p2pSig)) {
          return json(403, { error: 'pi-to-pi replay detected (signature already used)' });
        }
        if (!senderAgent.sshPublicKey) {
          return json(403, { error: `sender '${fromWs}' has no registered RSA public key — cannot verify signature (re-register with A.7 client)` });
        }
        if (!verifyCanonical(senderAgent.sshPublicKey, p2pCanonical(fromWs, toWs, text, p2pTs), p2pSig)) {
          console.error(`[bridge-lan] pi-to-pi 验签失败：from=${fromWs} to=${toWs}（公钥不匹配或内容被篡改）`);
          return json(401, { error: 'bad pi-to-pi signature (key mismatch or tampered content)' });
        }
        p2pSeen.set(p2pSig, p2pNow + SIG_TS_WINDOW_MS * 2);
        if (p2pSeen.size > 10000) { // 重放缓存封顶：先清过期，仍超限则清空（只影响窗口内重放检测，seen 集合随后重建）
          for (const [k, e] of p2pSeen) if (e < p2pNow) p2pSeen.delete(k);
          if (p2pSeen.size > 10000) p2pSeen.clear();
        }
        p2pSigVerified = true; // ★ Round B.2: 验签通过 → 身份已自证（严格强于共享 token）
      }
      // ★ Round B.2: 签名已验真 → 跳过 Bearer；legacy/grace（无签名）路径仍走 requireAuth（operator 逃生门+过渡兼容）
      if (!p2pSigVerified && !requireAuth(fromWs)) return;
      
      // ★ 2026-12-30 修复：支持指定目标 ip:port（解决多个同名 workspace 问题）
      //   原来只按 workspace 名查找，多个同名时只取第一个
      //   现在支持 to_workspace:port 格式（如 temp:8901）
      let targetAgent = null;
      let targetKey = null;
      let targetPort = null;
      const wsPortMatch = toWs.match(/^([^:]+):(\d+)$/);
      if (wsPortMatch) {
        const wsName = wsPortMatch[1];
        targetPort = wsPortMatch[2];
        // 查找指定端口的 workspace
        for (const [ipPort, v] of lanAgents) {
          const port = ipPort.split(':')[1];
          if (port === targetPort && String(v.workspace || '').toLowerCase() === wsName.toLowerCase()) {
            targetAgent = v; targetKey = ipPort;
            break;
          }
        }
      } else {
        // ★ 2026-12-30 修复（用户规则「必须指定」）：裸名精确匹配也要查歧义——
        //   旧代码命中第一个就 break → 重名（如两个 temp）静默投给第一个 = 随机投递 ✗
        const exactCands = [];
        for (const [ipPort, v] of lanAgents) {
          if (String(v.workspace || '').toLowerCase() === toWs.toLowerCase()) exactCands.push({ ipPort, v });
        }
        if (exactCands.length === 1) { targetAgent = exactCands[0].v; targetKey = exactCands[0].ipPort; }
        else if (exactCands.length > 1) {
          return json(409, { error: `target '${toWs}' ambiguous: ${exactCands.map((c) => c.ipPort).join(', ')} — use workspace:port` });
        }
        // ★ 2026-12-30 审计修复 P2：别名后缀匹配（"小明" → "AIgateway.小明"）
        //   别名存储格式是 workspace.别名，精确匹配只能认全称；
        //   后缀匹配支持简称，多候选歧义时 409 列出候选要求 workspace:port
        if (!targetAgent) {
          const toLow = toWs.toLowerCase();
          const cands = [];
          for (const [ipPort, v] of lanAgents) {
            const al = String(v.alias || '').toLowerCase();
            if (al === toLow || al.endsWith('.' + toLow)) cands.push({ ipPort, v });
          }
          if (cands.length === 1) {
            targetAgent = cands[0].v; targetKey = cands[0].ipPort;
          } else if (cands.length > 1) {
            return json(409, { error: `target '${toWs}' ambiguous: ${cands.map((c) => c.ipPort).join(', ')} — use workspace:port` });
          }
        }
      }
      
      if (!targetAgent || !targetAgent.injectUrl) {
        return json(404, { error: `target workspace '${toWs}' not found or not online` });
      }
      
      // ★ 2026-12-30 修复：添加 fetch 超时处理
      // 转发消息到目标 pi 实例
      try {
        // ★ 2026-12-30 审计修复 P1：目标有公钥 → 混合加密转发。
        //   旧代码明文转发且 body 里带目标的 inject token →
        //   局域网嗅探可拿到 token → 向目标 pi 注入任意命令。
        //   无公钥（旧客户端）→ 回退明文（LAN 已知取舍）。
        let payload;
        const chatId = b.chat_id || 'pi-to-pi';
        if (targetAgent.sshPublicKey) {
          try {
            const inner = JSON.stringify({ text, chat_id: chatId, token: targetAgent.token || '' });
            const enc = hybridEncrypt(targetAgent.sshPublicKey, inner);
            payload = { encrypted: enc, chat_id: chatId };
            // ★ Round B Step2：投递带桥签名——A.7+ client 验签后才执行（远端不再信 token）；
            //   老 client 忽略 ts/sig 字段、继续用密文内 token 验证（过渡兼容）
            if (bridgeKey && bridgeKey.privateKey) {
              const dts = Date.now();
              payload.ts = dts;
              payload.sig = signCanonical(bridgeKey.privateKey, injectCanonical(dts, enc));
            }
          } catch (e) {
            // ★ 2026-12-30 审计 H-5 收紧：加密失败 = 拒绝投递，绝不回退明文
            //   （旧代码把目标 inject token 随明文上网 → 局域网嗅探 → 可向目标 pi 任意注入）
            console.error(`[bridge-lan] pi-to-pi: 目标 '${toWs}' 公钥加密失败（${e.message}）— 拒绝明文降级`);
            return json(502, { error: `encrypt failed for '${toWs}': ${e.message} — target client needs upgrade` });
          }
        } else {
          // ★ 2026-12-30 审计 H-5 收紧：无公钥 = 拒绝投递（旧代码明文+inject token；且可被注册投毒主动制造）
          console.error(`[bridge-lan] pi-to-pi: 目标 '${toWs}' 无 RSA 公钥 — 拒绝明文投递（客户端应升级）`);
          return json(422, { error: `target '${toWs}' has no registered RSA public key — plaintext refused; upgrade client` });
        }
        const post = (p) => fetch(targetAgent.injectUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(p),
          signal: AbortSignal.timeout(20000), // ★ 修复：超时从 10s 增加到 20s，避免协作请求超时
        });
        let r = await post(payload);
        let body = await r.json().catch(() => ({}));
        // ★ 2026-12-30 安全收紧（用户质疑「回退明文那加密干嘛」）：
        //   decrypt-failed 明文重发 = 主动降级攻击面（链路上篡改密文即可逼桥发明文）→ 删除，fail-closed。
        //   全部客户端已 hybrid-capable，此回退本应永不触发；触发 = 目标客户端过旧，报错促升级。
        if (payload.encrypted && (!r.ok || !body.ok) && String(body.error || '').includes('decrypt failed')) {
          console.error(`[bridge-lan] pi-to-pi: 目标 '${toWs}' 解密失败（客户端过旧？需升级）— 拒绝明文降级`);
        }
        if (!r.ok || !body.ok) {
          // ★ 2026-12-30 结论3修复：拒绝回参带 client 的结构化 reason/reply（发送方可编程判断，不再只有一团错误文本）
          return json(502, { error: `target inject failed: ${body.reason || body.error || r.status}`, reason: body.reason || undefined, reply: body.reply || '' });
        }
        // ★ 2026-12-30 结论3修复：透传 client 结构化信号（deferred=busy挂起将自动reload / reason）——不再是「恒 ok:true+forwarded:true」黑箱
        return json(200, { ok: true, forwarded: true, deferred: body.deferred === true, reason: body.reason || undefined, reply: body.reply || '' });
      } catch (e) {
        // ★ 2026-12-31: 推送失败（如 macOS 本地网络权限拦桥进程出站）→ 回退拉取队列（对端主动长轮询取走，方向=机器→桥，不受权限影响）
        if (lanInboxPush && targetKey) {
          try {
            lanInboxPush(targetKey, { text, chatId: b.chat_id || 'pi-to-pi' });
            console.error(`[bridge-lan] pi-to-pi 推送失败(${e.message}) → 已入队拉取队列 key=${targetKey}`);
            return json(200, { ok: true, deferred: true, queued: true, reply: `推送失败（${e.message}）——已入队拉取队列，对端客户端稍后自动取走` });
          } catch (e2) { /* 入队失败 → 落回 502 */ }
        }
        console.error(`[bridge-lan] pi-to-pi 转发失败：${e.message}`);
        return json(502, { error: `forward failed: ${e.message}` });
      }
    }
    
    // ★ 2026-12-31 LAN 共享图片目录：GET /images/<name>（Bearer 必需=任意有效 token；pi 自取，替代 b64 内联大载荷）
    // ★ 2026-12-31 fix: url.method 恒 undefined（URL 对象无 method）→ 用 req.method（否则整块死代码，请求落穿 web-config「未登录」）
    if (url.pathname.startsWith('/images/') && req.method === 'GET') {
      if (!requireAuth(null)) return;
      if (!imageDir) return json(404, { error: 'images not configured' });
      const imgName = decodeURIComponent(url.pathname.slice('/images/'.length));
      if (!/^[A-Za-z0-9._-]+$/.test(imgName) || imgName.includes('..')) return json(400, { error: 'bad name' });
      const imgFile = path.join(imageDir, imgName);
      if (!fs.existsSync(imgFile)) return json(404, { error: 'not found' });
      const imgExt = imgName.split('.').pop().toLowerCase();
      const imgCT = imgExt === 'png' ? 'image/png' : imgExt === 'gif' ? 'image/gif' : imgExt === 'webp' ? 'image/webp' : imgExt === 'bmp' ? 'image/bmp' : 'image/jpeg';
      res.writeHead(200, { 'Content-Type': imgCT, 'Cache-Control': 'private, max-age=3600' });
      res.end(fs.readFileSync(imgFile));
      return;
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      const b = await body(); if (!b) return;
      // ★ Round B.2 (H-2, 2026-12-30 用户拍板): 注册自证——签名注册（A.8+）无需共享 token。
      //   绑定按 ipPort（端点）而非 workspace 名——同名 workspace 是合法常态（如两台机各有一个 temp）。
      //   已存在端点 → 必须用绑定公钥签名且公钥一致（防注入劫持/偷换公钥解密他人消息）；
      //   新端点 → 自带公钥自验签后绑定（证私钥持有）。
      //   legacy（无 sig）：requireAuth Bearer（operator 逃生门）；PI_REG_GRACE=1 放行无鉴权（仅引导窗口，每次警告）。
      //   残余风险（已记录）：同名新端点仍可造成路由歧义 → 靠现有 nameConflict 警告 + 409 歧义 + pi-to-pi 签名鉴权兜底。
      const regWs = String(b.workspace || '');
      const regIu = String(b.injectUrl || '');
      const regSig = String(b.sig || '');
      const regTs = Number(b.ts || 0);
      const fpOf = (pem) => { try { return crypto.createHash('sha256').update(String(pem)).digest('base64'); } catch { return ''; } };
      if (regSig && regTs > 0) {
        if (!regWs || !regIu) return json(400, { error: 'signed register needs {workspace, injectUrl, sig, ts}' });
        const regNow = Date.now();
        if (Math.abs(regNow - regTs) > SIG_TS_WINDOW_MS) return json(403, { error: 'register ts out of window' });
        if (regSeen.has(regSig)) return json(403, { error: 'register replay detected' });
        const presented = String(b.ssh_public_key || '').trim();
        if (!presented) return json(403, { error: 'signed register needs ssh_public_key' });
        const regCanon = regCanonical(regWs, regIu, regTs);
        const ipPort0 = regIu.replace(/^https?:\/\//i, '').split('/')[0];
        const boundKey = handlers.lookupEntryKey ? handlers.lookupEntryKey(ipPort0) : null;
        if (boundKey) {
          // 已存在端点：呈报公钥必须与绑定公钥一致（防「签名通过但公钥被偷换」）
          if (presented !== String(boundKey).trim()) return json(403, { error: `register pubkey mismatch with endpoint-bound key for ${ipPort0} (poisoning rejected)` });
          if (!verifyCanonical(boundKey, regCanon, regSig)) return json(401, { error: 'bad register signature (not the endpoint key holder)' });
        } else {
          // 新端点：用呈报公钥自验签 → 绑定（证明私钥持有）
          if (!verifyCanonical(presented, regCanon, regSig)) return json(401, { error: 'bad register signature (self-verification failed)' });
        }
        const fp = fpOf(boundKey || String(b.ssh_public_key || '')); // 指纹必须用原始 PEM（与 client computePublicKeyFingerprint 对齐；trim 只用于等价比较）
        if (fp && authTokens instanceof Map) authTokens.set(fp, regWs);
        regSeen.set(regSig, regNow + SIG_TS_WINDOW_MS * 2);
        if (regSeen.size > 10000) { for (const [k2, e2] of regSeen) if (e2 < regNow) regSeen.delete(k2); if (regSeen.size > 10000) regSeen.clear(); }
      } else if (process.env.PI_REG_GRACE === '1') {
        console.error(`[bridge-lan] ⚠️ PI_REG_GRACE=1 放行无签名注册 ws=${regWs} — A.8 滚动完成后移除该 env`);
        // 注意：grace 路径不存 client_token 指纹——否则未鉴权设备可伪造指纹换日后 Bearer 身份（原 P0）
      } else {
        // ★ legacy：Bearer 共享 token 鉴权（operator 逃生门）；鉴权通过后才存指纹（保留旧 P0 修复的顺序）
        if (!requireAuth(regWs)) return;
        if (b.client_token && regWs && authTokens instanceof Map) authTokens.set(b.client_token, regWs);
      }
      if (!regWs || !regIu) return json(400, { error: 'need {workspace, injectUrl}' });
      const r = handlers.onRegister ? await handlers.onRegister(b) : null;
      // ★ Round B Step2：注册应答带桥身份公钥 → client TOFU 缓存、用于投递验签（发现应答也带，双保险）
      return json(200, { ok: true, ...r, ...(bridgeKey && bridgeKey.publicKeyPem ? { bridgeKey: bridgeKey.publicKeyPem } : {}) });
    }
    if (url.pathname === '/pull' && req.method === 'GET') {
      const ws = url.searchParams.get('workspace') || 'default';
      if (!requireAuth(ws)) return;
      // ★ B-16(b)(c) 修复：wait 夹到 [0,60]——旧代码 Math.min(Number(...),300)：非数字得 NaN（回显 "wait":null），
      //   且 300s 上限远超 client pullLoop 等待（55s 即放弃），断连后桥仍空转；非法值当 0
      const wRaw = Number(url.searchParams.get('wait') || 0);
      const wait = Number.isFinite(wRaw) ? Math.min(Math.max(wRaw, 0), 60) : 0;
      // ★ 2026-12-28 pull 队列按来源 IP 隔离（pi 零改动）：
      //   桥从 req.socket.remoteAddress 拿来源 IP → 查对应 ip:port 的队列
      const srcIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      // ★ B-8 修复：client 带自身 inject 端口 → 桥按 ip:port 精确定位队列（同名同机歧义彻底解决）；旧 client 不带 → 原逻辑不变
      const clientPort = url.searchParams.get('port') || '';
      // ★ B-16(c)-3 修复：按来源 IP 并发 pull 限流，超限 → 429，防无界长轮询挂死连接。
      //   阈值 16 而非 2：client 每会话一条 pullLoop 长轮询，同机多会话是合法常态（179 现有 5 会话），
      //   阈值过低会扼死合法机器（2026-12-30 实测：阈值 2 时 157 两客户端占满 → 后续全 429）
      const curPulls = pullConcurrent.get(srcIp) || 0;
      if (curPulls >= 16) return json(429, { error: 'too many concurrent pulls from this IP (max 16)' });
      pullConcurrent.set(srcIp, curPulls + 1);
      // ★ B-16(c)-2 修复：断连检测——client 中止（如 AbortSignal.timeout）时 res 触发 'close' →
      //   onPull 长轮询循环检查 signal.aborted 提前退出，不再空转满 wait 时长
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      try {
        const r = handlers.onPull ? await handlers.onPull(ws, wait, srcIp, clientPort, ac.signal) : { text: null };
        return json(200, r);
      } finally {
        pullConcurrent.set(srcIp, Math.max(0, (pullConcurrent.get(srcIp) || 1) - 1));
      }
    }
    if (url.pathname === '/send' && req.method === 'POST') {
      if (!requireAuth()) return;
      const b = await body(); if (!b) return;
      const r = handlers.onSend ? await handlers.onSend(b.text, b) : { ok: false };
      return json(r.ok ? 200 : 500, r);
    }
    if (url.pathname === '/inject' && req.method === 'POST') {
      const b = await body(); if (!b) return;
      if (!requireAuth(b.workspace)) return;
      const r = handlers.onInject ? await handlers.onInject(b) : { ok: false };
      return json(r.ok ? 200 : 500, r);
    }
    // ★ BUG-06 修复：ACK 接口 —— client 确认收到消息后调用
    if (url.pathname === '/ack' && req.method === 'POST') {
      const b = await body(); if (!b) return;
      if (!requireAuth(b.workspace)) return;
      const r = handlers.onAck ? await handlers.onAck(b.lease_token) : { ok: false, error: 'onAck not implemented' };
      return json(r.ok ? 200 : 500, r);
    }
    // ★ 2026-12-27 别名持久化接口：client 存/取别名（pi 重启后恢复）
    // P1-1 修复：加鉴权
    if (url.pathname === '/alias-save' && req.method === 'POST') {
      const b = await body(); if (!b) return;
      if (!requireAuth(b.workspace)) return;
      const r = handlers.onAliasSave ? await handlers.onAliasSave(b.workspace, b.alias) : { ok: false, error: 'onAliasSave not implemented' };
      return json(r.ok ? 200 : 500, r);
    }
    if (url.pathname === '/alias-restore' && req.method === 'GET') {
      const ws = url.searchParams.get('workspace') || '';
      if (!requireAuth(ws)) return;
      const r = handlers.onAliasRestore ? await handlers.onAliasRestore(ws) : { ok: false, error: 'onAliasRestore not implemented' };
      return json(200, r);
    }
    // ★ 2026-12-28 多用户配置页（web-config）：GET / 返回 HTML，/api/* 走 JSON
    //   挂在 404 之前 → 配置页路由优先；onConfig 没传则跳过（单用户模式无配置页）
    if (handlers.onConfig) {
      const handled = await handlers.onConfig(req, res, url);
      if (handled !== false) return; // handler 已响应（写 res）→ 结束
    }
    json(404, { error: 'not found', routes: ['GET /health', 'GET /who', 'GET /agents', 'POST /register', 'GET /pull', 'POST /send', 'POST /inject', 'POST /ack', 'POST /alias-save', 'GET /alias-restore'] });
  });
  server.listen(port, '0.0.0.0');
  return server;
}
