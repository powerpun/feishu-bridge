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
    hit = sessions.find((s) => {
      const url = String(s.injectUrl || '');
      return wsOf(s).includes(wsPart) && url.includes(':' + portPart);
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

export function startDiscoveryResponder({ name = os.hostname(), port = HTTP_PORT, agents = () => 0 } = {}) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('message', (buf, rinfo) => {
    try {
      const m = JSON.parse(String(buf));
      if (m?.magic !== MAGIC) return;
      // ★ 响应带 IP: client 探测到桥后能直接连(主机名跨机解析不了 ✗)
      const reply = Buffer.from(JSON.stringify({ service: SERVICE, reply: true, name, port, ip: localLanIp(), agents: agents(), ts: Date.now() }));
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
  return sock;
}

/**
 * 起 HTTP 接口。
 *   handlers: { onRegister, onPull, onSend, onInject, stats }
 *   authTokens: Map<token, workspace> 或 null（null=不鉴权，仅供测试）
 */
export function startHttp({ port = HTTP_PORT, handlers = {}, authTokens = null } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    const body = async () => {
      let s = '';
      for await (const c of req) s += c;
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
      if (token !== authTokens) {
        json(403, { error: 'invalid token' });
        return false;
      }
      return true;
    };

    if (url.pathname === '/health') {
      return json(200, { service: SERVICE, status: 'ok', role: 'bridge', port, ...(handlers.stats ? handlers.stats() : {}) });
    }
    if (url.pathname === '/who') {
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
    if (url.pathname === '/register' && req.method === 'POST') {
      const b = await body();
      if (!requireAuth(b.workspace)) return;
      if (!b.workspace || !b.injectUrl) return json(400, { error: 'need {workspace, injectUrl}' });
      const r = handlers.onRegister ? handlers.onRegister(b) : null;
      return json(200, { ok: true, ...r });
    }
    if (url.pathname === '/pull' && req.method === 'GET') {
      const ws = url.searchParams.get('workspace') || 'default';
      if (!requireAuth(ws)) return;
      const wait = Math.min(Number(url.searchParams.get('wait') || 0), 300);
      // ★ 2026-12-28 pull 队列按来源 IP 隔离（pi 零改动）：
      //   桥从 req.socket.remoteAddress 拿来源 IP → 查对应 ip:port 的队列
      const srcIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      const r = handlers.onPull ? await handlers.onPull(ws, wait, srcIp) : { text: null };
      return json(200, r);
    }
    if (url.pathname === '/send' && req.method === 'POST') {
      if (!requireAuth()) return;
      const b = await body();
      const r = handlers.onSend ? await handlers.onSend(b.text, b) : { ok: false };
      return json(r.ok ? 200 : 500, r);
    }
    if (url.pathname === '/inject' && req.method === 'POST') {
      const b = await body();
      if (!requireAuth(b.workspace)) return;
      const r = handlers.onInject ? await handlers.onInject(b) : { ok: false };
      return json(r.ok ? 200 : 500, r);
    }
    // ★ BUG-06 修复：ACK 接口 —— client 确认收到消息后调用
    if (url.pathname === '/ack' && req.method === 'POST') {
      const b = await body();
      if (!requireAuth(b.workspace)) return;
      const r = handlers.onAck ? await handlers.onAck(b.lease_token) : { ok: false, error: 'onAck not implemented' };
      return json(r.ok ? 200 : 500, r);
    }
    // ★ 2026-12-27 别名持久化接口：client 存/取别名（pi 重启后恢复）
    // P1-1 修复：加鉴权
    if (url.pathname === '/alias-save' && req.method === 'POST') {
      const b = await body();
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
