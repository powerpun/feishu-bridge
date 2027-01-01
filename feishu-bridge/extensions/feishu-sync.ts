/**
 * feishu-sync —— pi ↔ 飞书 双向同步扩展（项目级：.pi/extensions/feishu-sync.ts）
 *
 * 做两件事：
 *  ① 出站：本会话每条**助手消息**完成后，镜像一份到飞书（你手机能看）
 *  ② 入站：本机 127.0.0.1:8899 起一个注入端点；feishu-bridge 收到飞书消息后 POST 到这里
 *         → pi.sendUserMessage(text) → **在「这个会话」里执行**（不再另起 pi 进程）
 *
 * 配置来源（按顺序找）：
 *   - 环境变量 PI_FEISHU_CONFIG（feishu.json 路径）
 *   - <cwd>/.pi/skills/feishu-bridge/.secrets/feishu.json
 *   - <cwd>/.secrets/feishu.json
 *   - ~/.pi/feishu.json
 *   feishu.json: { appId, appSecret, defaultChatId, mirror: true|false, allow: [open_id...] }
 *
 * 关闭镜像：feishu.json 里设 "mirror": false，或用 /feishu-sync off（命令）
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import dgram from 'node:dgram';
import path from 'node:path';
import crypto from 'node:crypto';
// ★ 2026-12-27 SessionManager 必须**静态 import**：pi 加载器把这些包映射到自己的副本，
//   但动态 import（await import）走 Node 默认解析 → 找不到包 ✗（/switch 一直失败的根因）
import { SessionManager } from '@earendil-works/pi-coding-agent';

const INJECT_PORT = Number(process.env.PI_FEISHU_INJECT_PORT || 8899);
// ⚠️ 必须在**模块顶层**：handler 里要用（之前写在 try 块里 → handler 看不到 → WORKSPACE is not defined ✗）
const WORKSPACE = path.basename(process.cwd());
const API_BASE = process.env.PI_FEISHU_API || 'https://open.feishu.cn';

function findConfig() {
  let skillsRoot = '';
  try { skillsRoot = fs.readFileSync(path.join(process.cwd(), '.pi', 'skills-root'), 'utf8').trim(); } catch {}
  const cands = [
    process.env.PI_FEISHU_CONFIG,
    skillsRoot ? path.join(skillsRoot, '.pi', 'skills', 'feishu-bridge', '.secrets', 'feishu.json') : null,
    path.join(process.cwd(), '.pi', 'skills', 'feishu-bridge', '.secrets', 'feishu.json'),
    path.join(process.cwd(), '.secrets', 'feishu.json'),
    path.join(os.homedir(), '.pi', 'feishu.json'),
  ].filter(Boolean);
  for (const f of cands) {
    try { return { file: f, cfg: JSON.parse(fs.readFileSync(f, 'utf8')) }; } catch { /* 下一个 */ }
  }
  return { file: null, cfg: {} };
}

/**
 * 飞书发来的东西先分类（纯函数，离线可测）：
 *   text    普通问题 → sendUserMessage
 *   command 斜杠命令 → pi 的 prompt() 只派发**扩展命令**（registerCommand），
 *           /name /new /model 这些是 UI/RPC 层的 → 注入路径根本到不了，必须在这里自己执行或明确拒绝
 */
export function classifyCommand(text) {
  const t = String(text || '').trim();
  const m = /^\/([A-Za-z0-9_:-]+)(?:\s+([\s\S]*))?$/.exec(t);
  if (!m) return { kind: 'text', text: t };
  return { kind: 'command', name: m[1].toLowerCase(), arg: (m[2] || '').trim(), raw: t };
}

/** 只能在有 UI/RPC 上下文的 pi 窗口里跑的内置命令（注入端点没有 ctx，硬跑会半残） */
export const UI_ONLY_COMMANDS = ['new', 'resume', 'fork', 'tree', 'compact', 'model', 'thinking', 'login', 'logout', 'settings', 'reload', 'export', 'share', 'session', 'clone', 'hotkeys', 'editor', 'clear', 'quit', 'exit', 'mcp', 'plugins'];

const DISCOVERY_MAGIC = 'PI_BRIDGE_DISCOVER';
const DISCOVERY_SERVICE = 'pi-feishu-bridge';

/** 子网广播（按网卡 IP+mask 算）。255.255.255.255 在 Windows 上常常发不出去 → 只发它等于发现不了 ✗ */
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

/** UDP 发现局域网里的飞书桥（magic/端口同 bridge-lan.mjs）。找不到返回 null，绝不抛 */
export function discoverBridge(timeoutMs = 2500) {
  return new Promise((resolve) => {
    let sock;
    try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); } catch { return resolve(null); }
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { sock.close(); } catch {} resolve(v); };
    sock.on('message', (buf, rinfo) => {
      try {
        const m = JSON.parse(String(buf));
        // ★ Round B.2 (A.8, H-1): 发现应答不再带 token（杀局域网明文 token 广播）——身份走注册签名 reg-v1
        if (m && m.service === DISCOVERY_SERVICE && m.reply) finish({ ip: rinfo.address, port: m.port || 8799, name: m.name || '', agents: m.agents ?? null, bridgeKey: m.bridgeKey || null });
      } catch { /* 不是我们的包 */ }
    });
    sock.on('error', () => finish(null));
    sock.bind(() => {
      try { sock.setBroadcast(true); } catch {}
      const msg = Buffer.from(JSON.stringify({ magic: DISCOVERY_MAGIC, service: DISCOVERY_SERVICE }));
      for (const ip of subnetBroadcasts()) { try { sock.send(msg, 0, msg.length, 8798, ip, () => {}); } catch {} }
      try { sock.send(msg, 0, msg.length, 8798, '127.0.0.1', () => {}); } catch {}
    });
    setTimeout(() => finish(null), timeoutMs);
  });
}

export default function (pi) {
  const { file, cfg } = findConfig();
  let mirror = cfg.mirror !== false;
  // 镜像模式：'feishu' = 只镜像由飞书触发的对话（默认，避免刷屏）；'all' = 本地对话也镜像
  let mirrorMode = cfg.mirrorMode || 'feishu';
  let injectedUntil = 0;
  let lastInjectedAt = 0;
  // 镜像窗口：默认 30 分钟；PI_FEISHU_MIRROR_MIN=0 → 永不过期（手机远程排查常常超 30 分钟 ✗）
  let MIRROR_MIN = Number(process.env.PI_FEISHU_MIRROR_MIN ?? 30);
  let MIRROR_MS = Number.isFinite(MIRROR_MIN) ? MIRROR_MIN * 60 * 1000 : 30 * 60 * 1000;
  let skippedLoggedAt = 0;
  // 是否正在跑任务：sendUserMessage 不带 deliverAs 在 streaming 时会被拒，
  // 而该错误被 core 吞成 extension error（HTTP 依旧 200）→ 消息静默丢失 ✗
  let busy = false;
  // ★ 2026-12-30 结论3修复（agent_settled 自reload模式）：busy 时 /reload 不再「拒绝」而是「挂起」。
  //   agent_settled = run 结束（docs/extensions.md:333-336），settled 后派发 /reload-self——
  //   不再依赖活跃期 sendUserMessage 排队（实测会被静默丢失：2026-12-30 19:38 ACK 但始终未生效）
  let pendingReload = false;
  try {
    pi.on('agent_start', () => { busy = true; });
    pi.on('agent_settled', () => {
      busy = false;
      if (pendingReload) {
        pendingReload = false; // 单次触发：即清，防 settled→send→settled 无限循环
        try { pi.sendUserMessage('/reload-self', { expandPromptTemplates: true }); }
        catch (e) { logErr(`settled 派发 reload 失败：${e.message}`); }
      }
    });
  } catch { /* 老版本没有这两个事件 */ }
  // 会话别名（让飞书能 @别名 路由到这个窗口 ✓）
  //   2026-12 改：**每个会话一份** —— `<cwd>/.pi/feishu-alias/<pid>`；
  //   同目录切片开多个会话时不再互相覆盖（旧版是单文件 `.pi/feishu-alias` ✗）
  const aliasDir = path.join(process.cwd(), '.pi', 'feishu-alias');
  const aliasFile = path.join(aliasDir, String(process.pid));
  const legacyAliasFile = path.join(process.cwd(), '.pi', 'feishu-alias');   // 兼容老的单文件（只读）
  let sessionName = '';   // pi 的会话名（/name 起的），拿到就拼成 <workspace>.<名字>
  let alias = '';         // 最终别名（空 = 用 <workspace>.<pid 后四位> 兜底）
  let bound = null;   // 注入端点端口（message_end 里要重新注册 → 必须是外层变量）
  let rebindToLan = null;   // UDP 发现到远端桥后，把端点从 127.0.0.1 重绑到网卡地址（async，resolve 时已真正监听；闭包，cross-scope）
  let portBeat = null;   // 30s 心跳定时器 —— reload 时必须 clearInterval，否则旧实例的定时器会一直写端口文件/刷日志 ✗

  // ★ 2026-12-25 pull 模式兜底：桥进程访问局域网失败（macOS 本地网络权限 EHOSTUNREACH）
  //   → 反向由本机主动 long-poll 桥的 /pull 拉消息（方向: 本机→桥，已验证通）
  //   桥在跨机投递失败时把消息入 lanInbox[workspace]；这里拉到了就调 deliverIncoming 注入本会话
  let pullStop = false;
  let pullStarted = false;
  async function pullLoop() {
    while (!pullStop) {
      try {
        const r = await fetch(`${BRIDGE_URL}/pull?workspace=${encodeURIComponent(WORKSPACE)}&wait=40&port=${encodeURIComponent(String(bound || ''))}`, {
          headers: bridgeHeaders(), signal: AbortSignal.timeout(55_000),
        });
        const j = await r.json().catch(() => ({}));
        if (j && j.text) {
          log(`pull 拉到消息（${String(j.text).length} 字，id=${j.id}）→ 注入当前会话`);
          const out = await deliverIncoming(String(j.text), { chat_id: j.chat_id, image_b64: j.image?.b64, image_mime: j.image?.mime, image_name: j.image?.name || '' });
          if (out.status === 200) {
            // ★ BUG-06 修复：注入成功 → 调用 /ack 确认
            try {
              const ackR = await fetch(`${BRIDGE_URL}/ack`, {
                method: 'POST',
                headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ lease_token: j.lease_token, workspace: WORKSPACE }),
                signal: AbortSignal.timeout(5_000),
              });
              const ackJ = await ackR.json().catch(() => ({}));
              if (ackJ.ok) {
                log(`✓ 消息 ${j.id} ACK 成功`);
              } else {
                logErr(`⚠️ ACK 失败：${JSON.stringify(ackJ).slice(0, 120)}`);
              }
            } catch (e) {
              logErr(`⚠️ ACK 调用失败：${e.message}`);
            }
          } else {
            logErr(`pull 注入失败：HTTP ${out.status} ${JSON.stringify(out.body).slice(0, 120)}`);
            // ★ BUG-06 修复：注入失败 → 不调 ACK，让租约超时后自动重入队
          }
        }
      } catch (e) {
        // 桥不可达/超时 → 歇 5s 再来（不刷日志）
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }
  function startPullLoop() {
    if (pullStarted) return;
    pullStarted = true;
    pullStop = false;
    pullLoop().catch(() => {});
    log('pull 轮询已启动（bridge=' + BRIDGE_URL + '）');
  }

  // 自动命名：不需要用户 `/name` —— 用**首条用户消息**生成一个稳定的短名
  //   规则：取第一行、去掉标点/emoji，中文取前 8 字、英文取前 3 个词（≤16 字符）
  let autoName = '';
  function deriveAutoName(text) {
    const first = String(text || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
    if (!first) return '';
    const cleaned = first.replace(/[`*_#>\[\](){}"'“”‘’、，。；：！？,.!?;:]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned) return '';
    const cjk = /[\u4e00-\u9fa5]/.test(cleaned);
    let name = cjk ? cleaned.replace(/\s+/g, '').slice(0, 8) : cleaned.split(' ').slice(0, 3).join('-').toLowerCase();
    return name.replace(/[^\w\u4e00-\u9fa5.-]/g, '').slice(0, 16);
  }
  function reloadAlias() {
    // ★ 必须**每次重新算**（不能用 `if (!alias)` 兜底：一旦被 pid 默认值写进去，
    //   后面自动名/会话名就再也覆盖不了了 ✗ 2026-12-04 踩过：自动命名永远显示 skills.0377）
    let a = '';
    try { a = fs.readFileSync(aliasFile, 'utf8').trim(); } catch { /* 没设 */ }
    // ★ 2026-12-27 当前 pid 文件没有 → 扫描同 workspace 其他 pid 的别名文件（取最新的非垃圾名）
    //   场景：pi 重启后 pid 变了，旧别名文件还在 → 不扫就丢别名 ✗
    if (!a) {
      try {
        const files = fs.readdirSync(aliasDir).filter((f) => /^\d+$/.test(f) && f !== String(process.pid));
        let bestTs = 0;
        for (const f of files) {
          try {
            const st = fs.statSync(path.join(aliasDir, f));
            const val = fs.readFileSync(path.join(aliasDir, f), 'utf8').trim();
            // 跳过 .bash/.NUL 垃圾名
            if (!val || /\.(bash|NUL)$/i.test(val)) continue;
            if (st.mtimeMs > bestTs) { bestTs = st.mtimeMs; a = val; }
          } catch { /* 单个文件读不了跳过 */ }
        }
      } catch { /* 目录读不了就算了 */ }
    }
    // 文件里可能只写了短名（!name pdf）→ 补成 <workspace>.pdf（手机 @pdf / @skills.pdf 都能命中）
    if (a && !a.includes('.')) a = `${WORKSPACE}.${a}`;
    if (!a) {
      try {
        const legacy = fs.readFileSync(legacyAliasFile, 'utf8').trim();
        if (legacy) a = legacy;
      } catch { /* 兼容老的单文件 */ }
    }
    // ★ 2026-12-27 用户要求：没别名就显示"（无）"，别用 .bash / .NUL 冒充
    //   去掉 sessionName/autoName 兜底（它们会生成 .bash 垃圾名）
    alias = a;
    return alias;
  }

  // pi 的会话名（/name 起的）：API 版本间可能不同 → 全部可选链 + try，拿不到就算了
  function readSessionName(ctx) {
    const cands = [
      () => ctx?.sessionManager?.getSessionName?.(),
      () => ctx?.sessionManager?.getName?.(),
      () => ctx?.session?.name,
      () => ctx?.sessionName,
      () => pi?.sessionManager?.getSessionName?.(),
    ];
    for (const f of cands) {
      try {
        const v = f();
        if (typeof v === 'string' && v.trim()) return v.trim();
      } catch { /* 这个 API 不存在 */ }
    }
    // ② 兜底：pi 把会话名**写在 session JSONL 里**（`"name":"http-ai-capture"`）
    //    ctx 的 API 随版本变 → 直接读文件最稳（扩展在沙箱外，能读 ~）
    //    只读最新那个 .jsonl，取最后出现的 name 字段
    try {
      const base = process.env.PI_SESSIONS_DIR || path.join(os.homedir(), '.pi', 'agent', 'sessions');
      const key = process.cwd().replace(/^\/+/, '').replace(/[\/\\:]/g, '-');
      const dirs = fs.readdirSync(base).filter((d) => d.includes(key) || d.includes(WORKSPACE));
      const files = [];
      for (const d of dirs.length ? dirs : fs.readdirSync(base)) {
        const p2 = path.join(base, d);
        let st;
        try { st = fs.statSync(p2); } catch { continue; }
        if (!st.isDirectory()) continue;
        for (const f of fs.readdirSync(p2)) {
          if (!f.endsWith('.jsonl')) continue;
          const fp = path.join(p2, f);
          try { files.push({ fp, m: fs.statSync(fp).mtimeMs }); } catch { /* skip */ }
        }
      }
      files.sort((a, b) => b.m - a.m);
      for (const { fp } of files.slice(0, 3)) {
        const lines = fs.readFileSync(fp, 'utf8').split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          const m = /"name"\s*:\s*"([^"]{1,64})"/.exec(lines[i] || '');
          if (m && m[1].trim()) return m[1].trim();
        }
      }
    } catch { /* 读不到就算了 */ }
    return '';
  }
  // ★ 时序说明（P3 复核）：regFile 在下方 L~1190 声明，本函数只在 exit（L~1200 注册，晚于 regFile 初始化）
  //   或运行时 handler 里被调用 → 任何调用时刻 regFile 均已初始化，TDZ 不会触发（Windows 侧疑虑已排除）
  function unpublish() { try { fs.unlinkSync(regFile); } catch {} }

  // ——— 注册到局域网飞书桥（POST /register）———
  // 为什么需要：桥靠 lanAgents 路由消息；不注册 → 手机发的消息送不进任何会话 ✗
  // 桥在本机 → 用 127.0.0.1；桥在别的机器 → 用本机局域网 IP（否则对方连不回来）
  let BRIDGE_URL = (process.env.PI_BRIDGE_URL || 'http://127.0.0.1:8799').replace(/\/+$/, '');
  // 桥启用鉴权后，所有发往桥的请求统一带 Bearer；未设 token 时与无鉴权桥兼容。
  // ★ 2026-12-30 修复：改为 let，允许从 UDP 发现响应自动更新 token
  let BRIDGE_TOKEN = (process.env.PI_BRIDGE_TOKEN || '').trim();
  
  // ★ 2026-12-30 修复：客户端使用 SSH 密钥对，无需手动配置 PI_BRIDGE_TOKEN
  //   原理：客户端生成 SSH 密钥对 → 注册时发送公钥 → 桥存储公钥 → 后续请求用私钥签名
  // ★ 2026-12-30 P1 修复（Windows 侧验收报告实测复现）：密钥按 workspace 隔离。
  //   旧：同机所有窗口共用 ~/.pi/feishu-bridge/ssh-key.feishu → CLIENT_TOKEN（公钥指纹）相同
  //   → 桥侧 authTokens[指纹]→workspace 被各窗口注册互相覆盖 → 非最后登记者
  //   发起 pi-to-pi 报 403 "token workspace mismatch"。
  //   新：ssh-key.feishu-<workspace>-<cwd哈希8位> → 每窗口独立身份，指纹互不覆盖。
  //   旧共享密钥文件保留不用（无需迁移，各窗口首次加载自动生成新钥并重新注册）。
  const SSH_KEY_DIR = path.join(os.homedir(), '.pi', 'feishu-bridge');
  const WS_KEY_TAG = `${String(WORKSPACE).replace(/[^A-Za-z0-9._-]/g, '_') || 'default'}-${crypto.createHash('sha256').update(process.cwd()).digest('hex').slice(0, 8)}`;
  const SSH_PRIVATE_KEY_FILE = path.join(SSH_KEY_DIR, `ssh-key.feishu-${WS_KEY_TAG}`);
  const SSH_PUBLIC_KEY_FILE = path.join(SSH_KEY_DIR, `ssh-key.feishu-${WS_KEY_TAG}.pub`);
  
  function loadOrGenerateSSHKeyPair() {
    try {
      // 尝试加载现有密钥对
      if (fs.existsSync(SSH_PRIVATE_KEY_FILE) && fs.existsSync(SSH_PUBLIC_KEY_FILE)) {
        const privateKey = fs.readFileSync(SSH_PRIVATE_KEY_FILE, 'utf8');
        const publicKey = fs.readFileSync(SSH_PUBLIC_KEY_FILE, 'utf8');
        if (privateKey && publicKey) {
          // ★ 2026-12-30 修复：验证密钥类型必须是 RSA（不是 Ed25519）
          //   旧版本使用 Ed25519（用于签名），新版本使用 RSA（用于加密）
          //   如果检测到 Ed25519 密钥，删除并重新生成 RSA 密钥
          if (privateKey.includes('BEGIN PRIVATE KEY') && publicKey.includes('BEGIN PUBLIC KEY')) {
            // 检查是否是 RSA 密钥（RSA 密钥的 PEM 包含 'RSA PRIVATE KEY' 或 'PRIVATE KEY' 且公钥包含 'PUBLIC KEY'）
            // Ed25519 密钥的 DER 前缀是 MC4CAQAwBQYDK2Vw，RSA 密钥的 DER 前缀是 MIGBAgEAMGoGCSqGSIb3DQEB
            // 简单检查：尝试解析为 RSA 密钥，如果失败则重新生成
            try {
              crypto.createPublicKey(publicKey);
              crypto.createPrivateKey(privateKey);
              // 如果能解析，再检查是否是 RSA
              const keyObject = crypto.createPrivateKey(privateKey);
              const keyType = keyObject.asymmetricKeyType;
              if (keyType === 'rsa') {
                // ★ B-10 修复：公私钥必须成对——旧代码只分别验证可解析，
                //   两文件漂移（.pub 损坏/旧钥残留）→ 桥用 A 加密、本机用 B 解密 → oaep decoding error（根因）
                try {
                  const derivedPub = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
                  if (derivedPub.trim() !== publicKey.trim()) {
                    console.error('[feishu-sync] 密钥对不匹配：.pub 与私钥不一致——以私钥为准修复 .pub');
                    try { fs.writeFileSync(SSH_PUBLIC_KEY_FILE, derivedPub, { mode: 0o644 }); } catch {}
                    return { privateKey, publicKey: derivedPub };
                  }
                } catch {}
                return { privateKey, publicKey };
              } else {
                // 不是 RSA 密钥（可能是 Ed25519），删除并重新生成
                try { fs.unlinkSync(SSH_PRIVATE_KEY_FILE); } catch {}
                try { fs.unlinkSync(SSH_PUBLIC_KEY_FILE); } catch {}
              }
            } catch (e) {
              // 解析失败，删除并重新生成
              try { fs.unlinkSync(SSH_PRIVATE_KEY_FILE); } catch {}
              try { fs.unlinkSync(SSH_PUBLIC_KEY_FILE); } catch {}
            }
          }
        }
      }
    } catch {};
    
    // 生成新的 SSH 密钥对（Ed25519）
    try {
      fs.mkdirSync(SSH_KEY_DIR, { recursive: true });
      // ★ 2026-12-30 修复：使用 RSA 密钥对（用于加密），而不是 Ed25519（用于签名）
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      });
      fs.writeFileSync(SSH_PRIVATE_KEY_FILE, privateKey, { mode: 0o600 });
      fs.writeFileSync(SSH_PUBLIC_KEY_FILE, publicKey, { mode: 0o644 });
      return { privateKey, publicKey };
    } catch (e) {
      // 不使用 logErr，因为此时还未定义
      return null;
    }
  }
  
  const SSH_KEY_PAIR = loadOrGenerateSSHKeyPair();
  
  // 计算公钥指纹（SHA256），作为认证 token
  function computePublicKeyFingerprint(publicKeyPem) {
    if (!publicKeyPem) return '';
    try {
      // 从 PEM 提取公钥并计算 SHA256 指纹
      const hash = crypto.createHash('sha256').update(publicKeyPem).digest('base64');
      return hash;
    } catch {
      return '';
    }
  }
  
  const CLIENT_TOKEN = computePublicKeyFingerprint(SSH_KEY_PAIR?.publicKey || '');
  const CLIENT_PRIVATE_KEY = SSH_KEY_PAIR?.privateKey || '';
  const bridgeHeaders = (extra = {}) => {
    const h = { ...extra };
    // ★ 2026-12-30 修复：使用 SSH 密钥指纹作为 token，无需手动配置 PI_BRIDGE_TOKEN
    //   如果设置了 PI_BRIDGE_TOKEN，使用它；否则使用 SSH 密钥指纹
    const token = BRIDGE_TOKEN || CLIENT_TOKEN;
    if (token) h['Authorization'] = `Bearer ${token}`;
    return h;
  };
  // ★ 桥应该**自动发现**（设计初衷）：没显式给 PI_BRIDGE_URL 时，本机找不到桥就用 UDP 探测局域网
  //   以前只认 127.0.0.1:8799 → 客户端机器上永远"注册到飞书桥失败：fetch failed"，必须人手设环境变量 ✗
  setTimeout(async () => {
    if (process.env.PI_FEISHU_BRIDGE === 'off') return;
    const explicit = (process.env.PI_BRIDGE_URL || '').trim();
    const looksLocal = !explicit || /^https?:\/\/(127\.0\.0\.1|localhost)\b/.test(explicit);
    if (!looksLocal) return;                             // 显式给了局域网/远端桥 → 尊重它，不猜
    const alive = await fetch(`${BRIDGE_URL}/health`, { signal: AbortSignal.timeout(1200) }).then((r) => r.ok).catch(() => false);
    if (alive) return;                                   // 本机就有桥 → 不用发现
    const d = await discoverBridge();
    if (!d) { logErr('UDP 发现飞书桥失败（本机没有桥，局域网也没应答）'); return; }
    BRIDGE_URL = `http://${d.ip}:${d.port}`;
    // ★ Round B Step2（A.7）：发现应答带桥身份公钥 → TOFU 缓存（register 应答还有一道双保险）
    if (d.bridgeKey) tofuBridgeKey(d.bridgeKey, 'UDP发现');
    // ★ Round B.2 (A.8, H-1): 发现不再自动获取 token——Bearer 一律用本机公钥指纹（bridgeHeaders 回退 CLIENT_TOKEN），
    //   注册身份走签名自证（reg-v1）。共享 token 不再下发到局域网。
    logErr(`UDP 发现飞书桥：${BRIDGE_URL}（${d.name}，agents=${d.agents}）`);
    // 桥在别的机器上 → 端点必须绑网卡地址，否则桥投递不进来（原来是 127.0.0.1 = 只能自己连自己）
    // ★ 必须等重绑真正完成（server.close + 重新 listen 回调）再注册：
    //   否则 registerToBridge 用的是旧 bound、且注册地址是 LAN IP，而实际还绑在 127.0.0.1 ✗
    if (rebindToLan) {
      const ok = bound ? await rebindToLan() : false;
      if (ok) logErr('端点重绑到网卡地址（原来绑的是 127.0.0.1，桥投递不进来）');
      else logErr('端点重绑失败（继续用 127.0.0.1，桥可能投递不进来）');
    }
    registerToBridge(bound);
  }, 1500);
  // ★ 2026-12-30 修复：自动生成 INJECT_TOKEN，无需手动设置 PI_FEISHU_INJECT_TOKEN
  //   原理：客户端生成随机 token → 注册时发给桥 → 桥存储 → 注入时发送 token
  //   这样用户无需手动设置 PI_FEISHU_INJECT_TOKEN
  const INJECT_TOKEN_FILE = path.join(os.homedir(), '.pi', 'feishu-bridge', 'inject-token');
  function loadOrGenerateInjectToken() {
    try {
      if (fs.existsSync(INJECT_TOKEN_FILE)) {
        const t = fs.readFileSync(INJECT_TOKEN_FILE, 'utf8').trim();
        if (t) return t;
      }
    } catch {};
    // 生成随机 token
    const token = crypto.randomBytes(24).toString('hex');
    try {
      fs.mkdirSync(path.dirname(INJECT_TOKEN_FILE), { recursive: true });
      fs.writeFileSync(INJECT_TOKEN_FILE, token, { mode: 0o600 });
    } catch (e) {
      // 不使用 logErr，因为此时还未定义
    }
    return token;
  }
  const INJECT_TOKEN = process.env.PI_FEISHU_INJECT_TOKEN || loadOrGenerateInjectToken();

  // ★ Round B Step2（A.7，P0-1 杀）：桥公钥 TOFU 缓存（SSH known_hosts 语义）。
  //   首次发现/注册应答时缓存桥身份公钥 → /inject 远程投递必须带桥签名，token 仅限回环。
  //   公钥变化 → 拒投递 + 大声报警（桥重建或 MITM）；手动恢复 = 删 BRIDGE_KEY_FILE 后重启重新 TOFU。
  const BRIDGE_KEY_FILE = path.join(os.homedir(), '.pi', 'feishu-bridge', 'bridge-key.pub');
  let trustedBridgeKey = null;
  let bridgeKeyLoaded = false;
  let lastKeyAlarm = '';
  const loadTrustedBridgeKey = () => {
    if (!bridgeKeyLoaded) {
      bridgeKeyLoaded = true;
      try { trustedBridgeKey = fs.readFileSync(BRIDGE_KEY_FILE, 'utf8').trim() || null; } catch { trustedBridgeKey = null; }
    }
    return trustedBridgeKey;
  };
  const bridgeKeyFpr = (pem) => crypto.createHash('sha256').update(pem).digest('hex');
  const tofuBridgeKey = (pem, source) => {
    const p = String(pem || '').trim();
    if (!p.includes('BEGIN PUBLIC KEY')) return false;
    const cached = loadTrustedBridgeKey();
    if (!cached) {
      try {
        fs.mkdirSync(path.dirname(BRIDGE_KEY_FILE), { recursive: true });
        fs.writeFileSync(BRIDGE_KEY_FILE, p + '\n', { mode: 0o600 });
        try { fs.chmodSync(BRIDGE_KEY_FILE, 0o600); } catch { /* 创建时已 600 */ }
        trustedBridgeKey = p;
        bridgeKeyLoaded = true;
        logErr(`已信任桥身份公钥（TOFU，来源=${source}）指纹 SHA256:${bridgeKeyFpr(p)}`);
        return true;
      } catch (e) { logErr(`桥公钥缓存写入失败 ${BRIDGE_KEY_FILE}: ${e.message}`); return false; }
    }
    if (cached !== p) {
      const fpr = bridgeKeyFpr(p);
      if (fpr !== lastKeyAlarm) {
        lastKeyAlarm = fpr;
        logErr(`⚠️ 桥身份公钥不一致！(新指纹 SHA256:${fpr}) — 可能桥重建或中间人攻击。拒绝该桥投递；人工核对后删 ${BRIDGE_KEY_FILE} 重启重新 TOFU`);
      }
      return false;
    }
    return true;
  };
  // /inject 验签重放缓存（sig → 过期时刻）；5000 条封顶，先清过期再全清
  const injectSeen = new Map();
  let bridgeState = null; // 'ok' | 'down' | null(未试过)
  // ★ BUG-1（2026-12-05 实测）：多网卡机器上 os.networkInterfaces() 第一张可能是
  //   Hyper-V/WSL 虚拟网卡（172.24.x）→ 注册给桥的 injectUrl 对方根本连不上 ✗
  //   规则：① 显式 $PI_FEISHU_INJECT_HOST 优先 ② 与 PI_BRIDGE_URL 同 /24 的地址 ③ 退而取第一张
  function lanIp() {
    const explicit = (process.env.PI_FEISHU_INJECT_HOST || '').trim();
    if (explicit) return explicit;
    let bridgeHost = '127.0.0.1';
    try { bridgeHost = new URL(BRIDGE_URL).hostname; } catch {}
    const prefix = /^\d+\.\d+\.\d+\./.exec(bridgeHost)?.[0] || null;
    const all = [];
    try {
      for (const list of Object.values(os.networkInterfaces() || {})) {
        for (const a of list || []) {
          if (a && a.family === 'IPv4' && !a.internal) all.push(a.address);
        }
      }
    } catch {}
    if (prefix) {
      const same = all.find((ip) => ip.startsWith(prefix));
      if (same) return same;                     // 和桥同网段（最可能通）
    }
    const real = all.find((ip) => !/^172\.(1[6-9]|2\d|3[01])\./.test(ip));  // 排除 Docker/WSL 私网段
    return real || all[0] || null;
  }
  // 本机能干哪些活（注册时上报；桥 /agents 会回显，派活前看得见）
  function detectCaps() {
    const caps = ['feishu'];
    try {
      const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
      const cdp = path.join(root, 'skills', process.env.PI_BROWSER_SKILL || 'browser-capture', 'scripts', 'cdp.mjs');
      if (fs.existsSync(cdp)) caps.push('webai');            // 有浏览器自动化技能
      if (fs.existsSync(path.join(root, 'tools', 'pdf_probe.py'))) caps.push('pdf');
    } catch { /* ignore */ }
    if (process.platform === 'darwin' && fs.existsSync('/Applications/Google Chrome.app')) caps.push('chrome');
    return caps;
  }

  // ★ 2026-12-27 别名持久化到桥：pi 重启后从桥恢复别名（不再丢）
  async function saveAliasToBridge(aliasVal) {
    try {
      await fetch(`${BRIDGE_URL}/alias-save`, {
        method: 'POST',
        headers: bridgeHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({ workspace: WORKSPACE, alias: aliasVal }),
        signal: AbortSignal.timeout(5000),
      });
    } catch { /* 桥不在就算了，本地文件还在 */ }
  }
  async function restoreAliasFromBridge() {
    try {
      const r = await fetch(`${BRIDGE_URL}/alias-restore?workspace=${encodeURIComponent(WORKSPACE)}`, { headers: bridgeHeaders(), signal: AbortSignal.timeout(5000) });
      const j = await r.json().catch(() => ({}));
      if (j && j.ok && j.alias) {
        // 本地没有别名文件 → 用桥存的
        try {
          fs.mkdirSync(aliasDir, { recursive: true });
          fs.writeFileSync(aliasFile, j.alias);
          log(`别名从桥恢复：${j.alias}（pi 重启不再丢）`);
        } catch { /* 写不了就算了 */ }
      }
    } catch { /* 桥不在就算了 */ }
  }

  // ★ 2026-12-30 新增：pi-to-pi 消息发送（通过桥中转）
  async function sendToPi(toWorkspace, text, chatId) {
    try {
      // ★ Round B Step1（A.7，P0-2 冒充杀）：发件人签名——桥用本机已注册 SSH 公钥严格验（无宽限）。
      //   text 截断与桥侧一致（20000）→ 两边规范串对齐；token 字段删除（签名才是身份门）。
      if (!SSH_KEY_PAIR) return { ok: false, error: 'no SSH keypair — cannot sign pi-to-pi (client broken?)' };
      const p2pText = String(text).slice(0, 20000);
      const p2pTs = Date.now();
      const p2pCanon = `pi2p-v1\n${WORKSPACE}\n${toWorkspace}\n${p2pText}\n${p2pTs}`;
      const p2pSig = crypto.createSign('RSA-SHA256').update(p2pCanon, 'utf8').sign(SSH_KEY_PAIR.privateKey).toString('base64');
      const r = await fetch(`${BRIDGE_URL}/pi-to-pi`, {
        method: 'POST',
        headers: bridgeHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          from_workspace: WORKSPACE,
          to_workspace: toWorkspace,
          text: p2pText,
          chat_id: chatId || 'pi-to-pi',
          sig: p2pSig,
          ts: p2pTs,
        }),
        // ★ 2026-12-30 审计修复 P2：超时对齐——客户端等待必须 > 桥转发超时（20s），
        //   否则桥还在等目标、客户端已放弃 → 消息迟到但显示失败
        signal: AbortSignal.timeout(25000), // 25s > 桥侧 20s
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok) {
        log(`pi-to-pi 消息发送成功：${WORKSPACE} → ${toWorkspace}`);
        return { ok: true, reply: j.reply || '' };
      } else {
        logErr(`pi-to-pi 消息发送失败：${j.error || r.status}`);
        return { ok: false, error: j.error || r.status };
      }
    } catch (e) {
      logErr(`pi-to-pi 消息发送异常：${e.message}`);
      return { ok: false, error: e.message };
    }
  }

  async function registerToBridge(port) {
    if (!port) return;
    const localBridge = /^https?:\/\/(127\.0\.0\.1|localhost)\b/.test(BRIDGE_URL);
    // ★ 上报给桥的 injectUrl：桥在本机 → 127.0.0.1（桥直接连）；跨机 → 本机 LAN IP（桥跨机连）。
    //   绑 0.0.0.0 后，桥无论用哪个地址都能连上；上报地址必须与桥的实际可达路径一致，
    //   否则桥登记了连不上的地址 ✗（BUG-1：多网卡时 lanIp 可能选错）。
    const host = localBridge ? '127.0.0.1' : (lanIp() || '127.0.0.1');
    if (!host) return;
    const injectUrl = `http://${host}:${port}/inject`;
    // ★ Round B.2 (A.8, H-2): 注册自证——用 workspace SSH 私钥签 reg-v1 规范串（桥按端点绑定公钥验）。
    //   已存在端点 → 公钥须与绑定一致+验签通过；新端点 → 自带公钥自验签后绑定。无需共享 token。
    const regTs = Date.now();
    const regSig = SSH_KEY_PAIR
      ? crypto.createSign('RSA-SHA256').update(`reg-v1\n${WORKSPACE}\n${injectUrl}\n${regTs}`, 'utf8').sign(SSH_KEY_PAIR.privateKey).toString('base64')
      : '';
    if (!regSig) logErr('⚠️ 缺少 SSH 密钥对，无法签名注册——新桥(A.8+)会拒绝无签名注册（仅 legacy Bearer 路径可过）');
    // ★ BUG-07 修复：session_id 用于多会话路由（必须在 fetch 对象外定义）
    const sessionId = sessionName || `${WORKSPACE}.${process.pid}`;
    try {
      const r = await fetch(`${BRIDGE_URL}/register`, {
        method: 'POST',
        headers: bridgeHeaders({ 'content-type': 'application/json' }),
        body: JSON.stringify({
          workspace: WORKSPACE,
          session_id: sessionId, // 新增：session 唯一标识
          injectUrl,
          // ★ Round B Step2（A.7）：不再上报 INJECT_TOKEN——远程 /inject 只认桥签名，token 仅限回环；
          //   去掉了 P0-1 的明文过网面（桥侧过渡兼容：老 client 仍上报，投递继续带密文内 token）
          alias: alias || undefined,
          session: sessionName || undefined, // 兼容旧字段
          // 能力位：让桥/别的机器看清"这台能不能开网页 AI"（BUG-B）
          caps: detectCaps(),
          // ★ 2026-12-30 修复：SSH 密钥自注册，桥自动接受 → 无需手动配置 PI_BRIDGE_TOKEN
          client_token: CLIENT_TOKEN,
          ssh_public_key: SSH_KEY_PAIR?.publicKey || undefined,
          // ★ Round B.2 (A.8, H-2): 注册签名自证（替代共享 token；桥按端点绑定公钥验签）
          sig: regSig || undefined,
          ts: regTs,
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.ok) {
        if (bridgeState !== 'ok') log(`已注册到飞书桥 ${BRIDGE_URL}（workspace=${WORKSPACE} → ${injectUrl}）`);
        bridgeState = 'ok';
        // ★ Round B Step2：注册应答带桥身份公钥 → TOFU 缓存（主保险，每次心跳都会经这里）
        if (j.bridgeKey) tofuBridgeKey(j.bridgeKey, 'register应答');
        // ★ 2026-12-27 别名持久化：注册成功后把别名存到桥（pi 重启后能恢复）
        if (alias) saveAliasToBridge(alias).catch(() => {});
        // ★ 全局别名冲突提示（2026-12-25）：桥回 aliasConflict → 告诉用户这别名被谁占了
        if (j.aliasConflict && j.aliasConflict.alias) {
          const c = j.aliasConflict;
          logErr(`⚠️ 别名冲突：「${c.alias}」已被 ${c.takenBy.join(', ')} 占用 → 发该别名会落到心跳最新的会话，建议 /feishu-sync alias 改名区分`);
        }
      } else {
        if (bridgeState !== 'down') logErr(`注册到飞书桥失败：HTTP ${r.status}（桥在跑吗？${BRIDGE_URL}/health）`);
        bridgeState = 'down';
        // ★ 2026-12-30 修复：401/403 也触发重新发现（桥重启后 token 变了，需要重新发现）
        //   原来只在 catch 分支（网络错误）才触发重发现，401 错误不会触发 → 桥重启后 client 永远连不上 ✗
        if (r.status === 401 || r.status === 403) {
          if (!rediscovertInFlight) {
            rediscovertInFlight = true;
            discoverBridge().then((d) => {
              rediscovertInFlight = false;
              if (d && `http://${d.ip}:${d.port}` !== BRIDGE_URL) {
                BRIDGE_URL = `http://${d.ip}:${d.port}`;
                // ★ Round B.2 (A.8, H-1): 重发现不再更新 token——身份走注册签名，Bearer 用本机指纹
                logErr(`401/403 后重新发现桥：${BRIDGE_URL}（${d.name}）→ 下次心跳重试`);
              }
            }).catch(() => { rediscovertInFlight = false; });
          }
        }
      }
    } catch (e) {
      if (bridgeState !== 'down') logErr(`注册到飞书桥失败：${e.code || e.message}（没有桥也正常，是可选组件）`);
      bridgeState = 'down';
      // ★ 修 b（2026-12-25）：心跳注册失败 → 触发重新 UDP 发现（桥重启/换 IP 后自动恢复）
      //   原来只在启动时 setTimeout 1500ms 发现一次，桥重启后本机 BRIDGE_URL 停在旧值 → 持续 fetch failed ✗
      //   防抖：只在离开 ok 状态后首次失败才重发现（避免每次心跳都广播）
      if (!rediscovertInFlight) {
        rediscovertInFlight = true;
        discoverBridge().then((d) => {
          rediscovertInFlight = false;
          if (d && `http://${d.ip}:${d.port}` !== BRIDGE_URL) {
            BRIDGE_URL = `http://${d.ip}:${d.port}`;
            // ★ Round B.2 (A.8, H-1): 重发现不再更新 token——身份走注册签名，Bearer 用本机指纹
            logErr(`心跳失败后重新发现桥：${BRIDGE_URL}（${d.name}）→ 下次心跳重试`);
          }
        }).catch(() => { rediscovertInFlight = false; });
      }
    }
  }
  let rediscovertInFlight = false;
  function unregisterFromBridge() { bridgeState = null; }


  let chatId = cfg.defaultChatId || (cfg.allowChats || [])[0] || null;
  let token = null;
  let tokenAt = 0;

  // 统一用**本地时间**（之前用 toISOString = UTC，比本地早 8 小时 ✗）
  const hhmmss = () => new Date().toLocaleTimeString('en-GB', { hour12: false });

  // 日志同时写 **stderr** 和 **共享文件**（库目录里，agent 能读到 → 镜像失败不再"看不见"）
  const sharedLog = (() => {
    const cands = [];
    const root = (() => { try { return fs.readFileSync(path.join(process.cwd(), '.pi', 'skills-root'), 'utf8').trim(); } catch { return ''; } })();
    if (root) cands.push(path.join(root, '.pi', 'feishu-sync.log'));                       // 首选：库目录（agent 能读）
    if (file) cands.push(path.join(path.dirname(path.dirname(file)), 'feishu-sync.log'));   // 次选：配置所在目录
    cands.push(path.join(process.cwd(), '.pi', 'feishu-sync.log'));                         // 兜底：本工作区
    return cands.filter(Boolean);
  })();
  const logFile = sharedLog.find((f) => { try { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.appendFileSync(f, ''); return true; } catch { return false; } }) || '';
  // ★ 默认**不记任何日志**（用户约定：没事不用 log，有问题才开 debug）
  //   正常排查：PI_FEISHU_DEBUG=1  → 文件 + 终端都记
  //   只看文件：PI_FEISHU_LOG_FILE=1
  //   **真错误**（起不来 / 镜像失败 / 桥连不上）仍然只写文件、绝不进 TUI —— 那是"有问题"该留的痕
  const DEBUG = process.env.PI_FEISHU_DEBUG === '1';
  const LOG_FILE_ONLY = process.env.PI_FEISHU_LOG_FILE === '1';
  const fmt = (msg) => `${hhmmss()} [${path.basename(process.cwd())}] ${msg}`;
  const log = (msg) => {
    if (!DEBUG && !LOG_FILE_ONLY) return;
    const line = fmt(msg);
    if (DEBUG) { try { console.error(line); } catch {} }
    if (logFile) { try { fs.appendFileSync(logFile, line + '\n'); } catch {} }
  };
  const logErr = (msg) => {                     // 只进文件，永不进 TUI
    if (!logFile) return;
    try { fs.appendFileSync(logFile, fmt(msg) + '\n'); } catch {}
  };

  async function tenantToken() {
    if (token && Date.now() - tokenAt < 3600 * 1000) return token;
    const r = await fetch(`${API_BASE}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
    });
    const j = await r.json();
    if (!j.tenant_access_token) throw new Error(`换 token 失败: ${j.msg || r.status}`);
    token = j.tenant_access_token;
    tokenAt = Date.now();
    return token;
  }

  async function sendText(text) {
    // ★ BUG-9（2026-12-05 实测）：客户端机器上没有 feishu.json，直连飞书 API 必失败 →
    //   默认**走中枢代发**（PI_BRIDGE_URL 指向桥机时用它的 POST /send）
    //   关掉：PI_FEISHU_VIA_HUB=0（比如中枢没起时退回本机直连）
    const hub = String(BRIDGE_URL || '').replace(/\/+$/, '');
    const hubIsLocal = /^https?:\/\/(127\.0\.0\.1|localhost)\b/.test(hub);
    // 显式 PI_FEISHU_VIA_HUB=1 时，即使桥在 127.0.0.1 也走中枢（单机也能验证这条路 ✓）
    const viaHubEnv = process.env.PI_FEISHU_VIA_HUB;
    // ★ 客户端一律**由中枢（Mac 桥）代发**：凭据只留在中枢，客户端不散 appSecret
    //   PI_FEISHU_VIA_HUB=0 可强制本机直连（调试用），=1 即使桥在 127.0.0.1 也走中枢
    const useHub = !!hub && (viaHubEnv === '1' || (viaHubEnv !== '0' && !hubIsLocal));
    if (useHub) {
      try {
        const r = await fetch(`${hub}/send`, {
          method: 'POST',
          headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ text: String(text || ''), chat_id: chatId || undefined }),
          signal: AbortSignal.timeout(8000),
        });
        if (r.ok) return;                        // 中枢代发成功 ✓
        throw new Error(`中枢 /send HTTP ${r.status}`);
      } catch (e) {
        // 中枢不可用 → 退到本机直连（有 feishu.json 的机器仍然能发）
        log(`中枢代发失败，改本机直连：${e.message}`);
      }
    }
    if (!cfg.appId || !cfg.appSecret) throw new Error('feishu.json 缺 appId/appSecret（客户端请让中枢代发：PI_BRIDGE_URL 指向桥）');
    if (!chatId) throw new Error('缺 defaultChatId');
    const t = await tenantToken();
    // 飞书单条文本上限较大，这里保险起见每 3500 字切一段
    const parts = [];
    let rest = String(text || '');
    while (rest.length > 3500) { parts.push(rest.slice(0, 3500)); rest = rest.slice(3500); }
    parts.push(rest);
    for (const p of parts) {
      const r = await fetch(`${API_BASE}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` },
        body: JSON.stringify({ receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text: p }) }),
      });
      const j = await r.json().catch(() => ({}));
      if (j.code !== 0) throw new Error(`发送失败: ${j.msg || r.status}`);
    }
  }

  function messageText(event) {
    const m = event && (event.message || event.assistantMessage || event);
    if (!m) return '';
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) return m.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('\n');
    if (typeof m.text === 'string') return m.text;
    return '';
  }

  // ① 出站：助手消息 → 飞书
  // 开新会话/重载时就把名字定下来：从当前分支里找**首条用户消息**（老会话也适用）
  //   → 手机里看到的是 @skills.<人话名字>，而不是 @skills.0227（pid 后四位）✗
  if (typeof pi.on === 'function') {
    pi.on('session_start', (ctx) => {
      try {
        const nm = readSessionName(ctx);
        if (nm) sessionName = nm;
        if (!autoName) {
          const branch = ctx?.sessionManager?.getBranch?.() || [];
          for (const entry of branch) {
            const m = entry?.message || entry?.entry?.message || entry;
            if (m && m.role === 'user') {
              const n = deriveAutoName(messageText({ message: m }));
              if (n) { autoName = n; break; }
            }
          }
        }
        reloadAlias();
        log(`会话路由名：${alias}（自动名来自首条消息；要改：/feishu-sync alias <名字>）`);
        registerToBridge(bound);
      } catch (e) {
        log(`session_start 取名失败（不影响会话）：${e.message}`);
      }
    });
  }

  pi.on('message_end', async (event) => {
    // 注意：payload 必须在 try **外面** 声明 —— 之前把 text 放在 try 里，catch 里引用它就 ReferenceError（踩过 ✗）
    let payload = '';
    try {
      // 自动取名：第一条用户消息定下来就不改了（稳定，不会因为后续对话漂移）
      if (!autoName) {
        const role0 = event?.message?.role || event?.role;
        if (role0 === 'user') {
          const t = messageText(event);
          const n = deriveAutoName(t);
          if (n) {
            autoName = n;
            reloadAlias();
            log(`会话自动命名：${alias}（来自首条消息；要改就 /feishu-sync alias <名字>）`);
            registerToBridge(bound);
          }
        }
      }
      if (!mirror) return;
      if (mirrorMode === 'feishu' && MIRROR_MS > 0 && Date.now() > injectedUntil) {
        // ★ BUG-A（2026-12-05 实测）：以前这里**静默 return** → 手机上"某一轮之后就没消息了"，
        //   分不清是没进桥/窗口过期/发送失败。现在：每 10 分钟最多记一条，并写进 /health。
        if (!skippedLoggedAt || Date.now() - skippedLoggedAt > 10 * 60 * 1000) {
          skippedLoggedAt = Date.now();
          const mins = lastInjectedAt ? Math.round((Date.now() - lastInjectedAt) / 60000) : -1;
          log(`跳过镜像：镜像窗口已过期（上次飞书注入 ${mins >= 0 ? mins + ' 分钟前' : '从未'}；` +
              `PI_FEISHU_MIRROR_MIN=${MIRROR_MIN}，0=不过期；临时绕法 /feishu-sync mode all）`);
        }
        return;
      }
      const role = event?.message?.role || event?.role;
      const text = messageText(event);
      if (role !== 'assistant' || !text.trim()) return;
      payload = `[${WORKSPACE}] ${text}`;
      try {
        await sendText(payload);
      } catch (e1) {
        // 一次重试（网络抖动 / token 刚过期）：换 token 再发
        logErr(`镜像首次失败，重试中：${e1.message}`);
        token = null; tokenAt = 0;
        await new Promise((r) => setTimeout(r, 1500));
        await sendText(payload);
        log('镜像重试成功 ✓');
      }
    } catch (e) {
      logErr(`镜像失败（不影响会话）: ${e.message}（chat=${String(chatId).slice(0, 12)}… len=${payload.length}）`);
    }
  });

  // ★ 2026-12-25 pull 模式：把「收到文本 → 注入当前会话」抽成可复用函数
  // ── 协作闭环 v2（2026-12-30）：目标驱动结束 ────────────────────────
  // 结束标志 = 用户定的目标：回复到达 ≠ done（进 awaiting-eval 等评估）；
  // 只有显式 collab-done（目标达成）/ collab-cancel（放弃）才关闭——系统绝不自动关。
  // 不确定就不停：超阈值未动 → 周期提醒催评估/追问，不确定一律当「未达成、继续」。
  const COLLAB_TIMEOUT_MIN = Math.max(1, Number(process.env.PI_COLLAB_TIMEOUT_MIN || 120));
  // id → { id, to, task, goal, rounds, status: pending|awaiting-eval|done|cancelled, lastEventAt, remindedAt }
  const collabState = new Map();
  // ★ 2026-12-31 用户规则：collab 默认关闭（防协作消息污染会话上下文）——/feishu-sync collab-on 显式打开
  //   内存态：/reload 或重启后回到默认关闭；关闭期间入站协作消息一律拒收不注入（回执同步告知发起方）
  let collabEnabled = false;

  function formatCollabMessage(raw) {
    const t = String(raw || '').trim();
    // 追问反馈：[COLLAB-FOLLOWUP:id:FROM:addr] 反馈
    let m = /^\[COLLAB-FOLLOWUP:([^\]:]+):FROM:([^\]]+)\]\s*([\s\S]*)$/.exec(t);
    if (m) {
      const id = m[1], from = m[2], fb = (m[3] || '').trim() || '（空反馈）';
      return {
        kind: 'followup', id,
        text: [
          '【协作反馈】对方对协作任务有追问反馈（按反馈继续改进，然后再次回复）。',
          '',
          `任务 ID: ${id}`,
          `发起方: ${from}`,
          '反馈内容:',
          fb,
          '',
          `改进后请回复：/feishu-sync reply ${id} ${from} <结果内容>`,
        ].join('\n'),
      };
    }
    // 任务：[COLLAB:id:FROM:addr] 正文；正文可含 [GOAL] 目标\n[TASK] 任务
    m = /^\[COLLAB:([^\]:]+):FROM:([^\]]+)\]\s*([\s\S]*)$/.exec(t);
    if (m) {
      const id = m[1], from = m[2];
      let body = (m[3] || '').trim();
      let goal = '';
      const gm = /^\[GOAL\]\s*([\s\S]*?)\s*\n\[TASK\]\s*([\s\S]*)$/.exec(body);
      if (gm) { goal = gm[1].trim(); body = gm[2].trim(); }
      if (!body) body = '（空任务）';
      return {
        kind: 'collab', id, goal,
        text: [
          '【协作任务】你收到了一个来自另一台 pi 的协作任务（系统自动投递，不是人手打的）。',
          '',
          `任务 ID: ${id}`,
          `发起方: ${from}`,
          goal ? `完成标准（目标）: ${goal}` : '完成标准（目标）: （未指定——把任务完成即可回复）',
          '任务内容:',
          body,
          '',
          '你需要做的:',
          '1. 完成上述任务（直接用你自己的能力和工具，与平常任务无异）；',
          goal ? '2. 回复前先对照「完成标准」自查：未达标就继续做，或在结果里如实说明差距；' : '2. 完成后必须把结果回传给发起方：',
          `   /feishu-sync reply ${id} ${from} <结果内容>；`,
          '3. 若无法完成，同样要回送原因，不要让发起方无限等。',
        ].join('\n'),
      };
    }
    // 结果回复：[REPLY:id] result —— 回复到达 ≠ 完成：给评估指令，不确定当未达成
    m = /^\[REPLY:([^\]]+)\]\s*([\s\S]*)$/.exec(t);
    if (m) {
      const id = m[1];
      const e = collabState.get(id);
      const lines = [
        '【协作结果】你发起的协作任务已由对方处理并回复。',
        '',
        `任务 ID: ${id}`,
      ];
      if (e) {
        lines.push(`轮次: 已收到第 ${e.rounds} 轮回复`);
        lines.push(`目标: ${e.goal || '（未指定）'}`);
      }
      lines.push(
        '结果内容:',
        (m[2] || '').trim() || '（空结果）',
        '',
        '请评估「完成标准（目标）」是否达成：',
        `- 达成 → 关闭本次协作：/feishu-sync collab-done ${id}`,
        `- 未达成或不确定 → 继续给对方发反馈：/feishu-sync collab-followup ${id} <反馈内容>`,
        '- 不确定就当未达成，不要停（系统不会自动关闭，也不会替你标完成）。',
      );
      return { kind: 'reply', id, text: lines.join('\n') };
    }
    return { kind: 'text', text: raw };
  }

  function collabTrack(id, to, task, goal) {
    collabState.set(id, { id, to, task: String(task || '').slice(0, 300), goal: String(goal || ''), rounds: 1, status: 'pending', lastEventAt: Date.now(), remindedAt: 0 });
    if (collabState.size > 50) {   // 上限：淘汰最老已关闭条目
      for (const [k, v] of collabState) { if (v.status === 'done' || v.status === 'cancelled') { collabState.delete(k); break; } }
    }
  }

  // 回复到达 → awaiting-eval（≠ done：只有显式 collab-done 才关闭）
  function collabMarkReplied(id) {
    const e = collabState.get(id);
    if (e && (e.status === 'pending' || e.status === 'awaiting-eval')) { e.status = 'awaiting-eval'; e.lastEventAt = Date.now(); e.remindedAt = 0; }
  }

  // 巡检（60s）：pending/awaiting-eval 超阈值未动 → 提醒催评估/追问（绝不自动关闭——目标未达成就不停）
  function collabSweep() {
    if (!collabEnabled) return;   // ★ 关闭时不再注入提醒（存量任务状态保留，重新打开后恢复提醒）
    const now = Date.now();
    for (const e of collabState.values()) {
      if (e.status !== 'pending' && e.status !== 'awaiting-eval') continue;
      const idleMin = Math.round((now - e.lastEventAt) / 60000);
      if (idleMin < COLLAB_TIMEOUT_MIN) continue;
      if (e.remindedAt === e.lastEventAt) continue;   // 这段状态已提醒过，不重复刷屏
      e.remindedAt = e.lastEventAt;
      const msg = e.status === 'awaiting-eval'
        ? `[协作提醒] 任务 ${e.id} 第 ${e.rounds} 轮结果已收到 ${idleMin} 分钟，仍在等待评估。\n目标: ${e.goal || '（未指定）'}\n目标达成 → /feishu-sync collab-done ${e.id}；未达成或不确定 → /feishu-sync collab-followup ${e.id} <反馈>（不确定=当未达成，继续）。`
        : `[协作提醒] 任务 ${e.id}（目标 ${e.to}）${idleMin} 分钟没有回复。\n目标: ${e.goal || '（未指定）'}\n可追问 /feishu-sync collab-followup ${e.id} <任务>，或放弃 /feishu-sync collab-cancel ${e.id}。`;
      try { pi.sendUserMessage(msg, busy ? { deliverAs: 'steer' } : undefined); }
      catch (err) { log(`协作提醒注入失败: ${err && err.message ? err.message : err}`); }
    }
  }
  const collabTimer = setInterval(collabSweep, 60_000);
  if (collabTimer && typeof collabTimer.unref === 'function') collabTimer.unref();

  //   HTTP /inject 与 pull 轮询共用（macOS 本地网络权限导致桥进程回连局域网失败 → 本机主动拉）
  //   返回 { status, body }，由调用方写回（HTTP 响应 或 日志）
  async function deliverIncoming(text, payload = {}) {
    // ★ B-4 修复：飞书图片落盘 + 路径附进文本——pi sendUserMessage 无原生图片参数（docs 已确认），
    //   落盘让多模态模型用 read 工具查看；旧代码还原了 image_b64 却无人消费（图片静默丢失）
    if (payload.image_b64 || payload.image_name) {
      try {
        const imgDir = path.join(os.homedir(), '.pi', 'feishu-bridge', 'incoming');
        fs.mkdirSync(imgDir, { recursive: true });
        const mime = String(payload.image_mime || 'image/jpeg');
        const ext = mime.includes('png') ? 'png' : mime.includes('gif') ? 'gif' : mime.includes('webp') ? 'webp' : 'jpg';
        const imgPath = path.join(imgDir, `img-${Date.now()}.${ext}`);
        let buf;
        if (payload.image_name) {
          // ★ 2026-12-31 LAN 共享图片目录：从桥 /images/<name> 拉取（Bearer），替代 b64 内联（零 base64 损坏面）
          const r = await fetch(`${BRIDGE_URL}/images/${encodeURIComponent(payload.image_name)}`, { headers: bridgeHeaders(), signal: AbortSignal.timeout(10000) });
          if (!r.ok) throw new Error(`bridge /images HTTP ${r.status}`);
          buf = Buffer.from(await r.arrayBuffer());
        } else {
          buf = Buffer.from(payload.image_b64, 'base64'); // 兜底：旧桥（b64 内联）
        }
        fs.writeFileSync(imgPath, buf);
        text += `\n\n[飞书图片已存盘：${imgPath}（${mime}）——如需查看图片内容，用 read 工具读取该文件]`;
        log(`图片已存盘：${imgPath}（${buf.length} bytes${payload.image_name ? ` from bridge /images/${payload.image_name}` : ' b64 fallback'}）`);
      } catch (e) { logErr(`图片存盘失败：${e?.message || e}`); text += `\n\n[飞书图片获取失败：${e?.message || e}——图片未送达]`; }
    }
    // ★ 2026-12-30 协作格式化器：[COLLAB:...]/[REPLY:...] 改写成明确指令再喂模型——
    //   协议随消息走，目标侧模型不需要预先「知道」协议（以前是裸文本 ✗）
    const fmt = formatCollabMessage(text);
    // ★ collab 默认关闭 gate（2026-12-31 用户规则）：关闭时入站 collab/followup/reply 一律不注入——
    //   拒绝原因经 inject 回执同步回发起方（零污染）；reply 只吞不注（对侧可能也关了）
    if (!collabEnabled && (fmt.kind === 'collab' || fmt.kind === 'followup' || fmt.kind === 'reply')) {
      logErr(`collab disabled: inbound ${fmt.kind} ${fmt.id || ''} rejected, not injected`);
      return { status: 200, body: { ok: true, handled: true, reply: `对端 ${WORKSPACE} 的 collab 默认关闭（打开：/feishu-sync collab-on），协作消息不被接收、不注入上下文` } };
    }
    if (fmt.kind === 'reply') collabMarkReplied(fmt.id);   // 回复到达 ≠ 完成：进 awaiting-eval 等目标评估
    text = fmt.text;
    // ★ 手机发 `/命令`：prompt() 只派发**扩展命令**，/name /new /model 这些是 UI/RPC 层的 →
    //   注入路径根本到不了。→ /name 自己执行（实测 pi.setSessionName() 在 HTTP 回调里没问题）；
    //   扩展命令/技能交给 sendUserMessage(expandPromptTemplates)；其余如实拒绝，
    //   绝不当普通消息喂模型（会污染对话 ✗）
    const cmd = classifyCommand(text);
    const answer = (reply) => {
      logErr(`[cmd] ${cmd.raw.slice(0, 40)} → ${String(reply).replace(/\s+/g, ' ').slice(0, 100)}`);  // ★ logErr 确保写入（log 默认不写文件，诊断看不到）
      return { status: 200, body: { ok: true, handled: true, reply } };
    };
    if (cmd.kind === 'command') {
      if (cmd.name === 'name') {
        try {
          const cur = pi.getSessionName?.() || sessionName || '(未命名)';
          if (!cmd.arg) return answer(`当前会话名：${cur}\n飞书路由：@${reloadAlias()}`);
          pi.setSessionName(cmd.arg);
          sessionName = cmd.arg;
          autoName = '';                                  // 手输了名字就别再让首条消息覆盖它
          reloadAlias();
          registerToBridge(bound);                        // 别名跟着变 → 手机 @新名 立刻能到
          return answer(`会话名已设：${cmd.arg}\n飞书路由：@${reloadAlias()}`);
        } catch (e) { return answer(`/name 失败：${e.message}`); }
      }
      // ★ 自我重载：注入端点没有 command ctx，但扩展命令的 handler 有 →
      //   先回执、再派发 /reload-self（delay 是因为 reload 会关掉本端点的 server）
      if (cmd.name === 'reload' || cmd.name === 'reload-self') {
        // ★ 2026-12-30 结论3修复：双路径都挂起+结构化回参。busy → settled 自动派发，
        //   回参 ok:true+deferred:true+reason:'busy'（不再藏中文文本里，桥透传给发送方可编程判断）；
        //   idle → 照旧派发，但也挂起兜底（sendUserMessage 被吞时 settled 兜底；reload 成功后
        //   实例被替换+命令 handler 清标志，防双重 reload）
        pendingReload = true;
        if (busy) {
          const r = answer('pi 正在跑任务——reload 已挂起，结束后自动执行（无需重发）');
          r.body.deferred = true;
          r.body.reason = 'busy';
          return r;
        }
        const r = answer('正在重载扩展…（端点会断开 1-2 秒，之后 /health 应可用）');
        setTimeout(() => {
          try { pi.sendUserMessage('/reload-self', { expandPromptTemplates: true }); }
          catch (e) { log(`reload 触发失败：${e.message}`); }
        }, 300);
        return r;
      }
      // ★ 2026-12-27 /switch：列会话/切换会话（扩展命令，有 command ctx → 能 switchSession）
      //   用户问：/resume 为什么不可以 → 它是 UI/RPC 层命令，注入端点到不了；
      //   这里用我们注册的 /switch 扩展命令实现等价能力（SessionManager.list + ctx.switchSession）
      if (cmd.name === 'switch' || cmd.name === 'resume') {
        if (busy) return answer('pi 正在跑任务，结束后再切会话');
        const r = answer(cmd.name === 'resume' ? '正在列出会话…（/switch 也可用）' : '正在列出会话…');
        setTimeout(() => {
          try { pi.sendUserMessage(`/switch ${cmd.arg || ''}`.trim(), { expandPromptTemplates: true }); }
          catch (e) { log(`switch 触发失败：${e.message}`); }
        }, 300);
        return r;
      }
      let known = [];
      try { known = pi.getCommands?.() || []; } catch { /* 拿不到就按未知处理 */ }
      const knownNames = new Set(known.map((c) => String(c.name).toLowerCase()));
      if (UI_ONLY_COMMANDS.includes(cmd.name) && !knownNames.has(cmd.name)) {
        return answer(`/${cmd.name} 只能在 pi 窗口里跑（注入端点没有 UI 上下文）\n可用：/name <名字>、/feishu-sync …、/skill:*；手机本地方便的见 !help`);
      }
      if (!knownNames.has(cmd.name)) {
        return answer(`未知命令 /${cmd.name}（没有已注册的扩展命令/技能同名）\n可用：/name <名字>、/feishu-sync …、/skill:*`);
      }
      if (busy) return answer(`pi 正在跑任务，命令 /${cmd.name} 没投递（等它结束再发）`);
    }
    try {
      // ★ 手机发 `!命令` → 扩展本地执行（零 token、不进模型）
      //   注意：pi 的**原生**命令（/reload /new /resume /name）是 command-only，
      //   在 HTTP 回调里调会死锁（官方文档明确）→ 这里只做我们自己能做的，其余如实回复 ✗
      if (/^[!！]/.test(text)) {
        const rawCmd = text.replace(/^[!！]/, '').trim();
        const parts = rawCmd.split(/\s+/);
        const cmd = (parts[0] || 'help').toLowerCase();
        const arg = parts.slice(1).join(' ');
        const hubUrl = String(BRIDGE_URL || '').replace(/\/+$/, '');
        const push = async (msg) => {
          try {
            await fetch(`${hubUrl}/send`, {
              method: 'POST',
              headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({ text: msg, chat_id: chatId || undefined }),
              signal: AbortSignal.timeout(6000),
            });
          } catch { /* 发不出去只写日志 */ }
          log(`[!${cmd}] ${String(msg).slice(0, 120)}`);
          return msg;
        };
        let out = '';
        if (cmd === 'help') {
          out = [
            '手机可用命令（! 开头，零 token）：',
            '  !name <名字>      给会话起名 → @<workspace>.<名字>',
            '  !mode all|feishu  镜像模式（all=全推 / feishu=只推飞书触发的）',
            '  !on / !off        镜像开 / 关',
            '  !window <分钟>    镜像窗口（0=不过期，默认 30）',
            '  !status           本会话状态（名字/端口/窗口剩余）',
            '  !ping             活着吗',
            '',
            'pi 原生命令（/reload /new /resume）只能在终端里敲 —— 扩展无权后台执行 ✗',
          ].join('\n');
        } else if (cmd === 'ping') {
          out = `pong（${WORKSPACE} ${new Date().toLocaleTimeString('en-GB', { hour12: false })}）`;
        } else if (cmd === 'name') {
          if (!arg) out = `当前名字：${reloadAlias()}（改：!name <名字>）`;
          else {
            try {
              fs.mkdirSync(aliasDir, { recursive: true });
              fs.writeFileSync(aliasFile, String(arg).trim());
              autoName = '';
              reloadAlias();
              saveAliasToBridge(alias).catch(() => {});   // ★ 别名持久化到桥
              registerToBridge(bound);
              out = `已改名：${alias}（手机发 @${alias} 或 @${String(arg).trim()} 都能到）`;
            } catch (e) { out = `写别名失败：${e.message}`; }
          }
        } else if (cmd === 'mode') {
          mirrorMode = String(arg).toLowerCase() === 'feishu' ? 'feishu' : 'all';
          out = `镜像模式：${mirrorMode}`;
        } else if (cmd === 'on' || cmd === 'off') {
          mirror = cmd === 'on';
          out = `飞书镜像：${mirror ? '开' : '关'}`;
        } else if (cmd === 'window') {
          const n = Number(arg);
          if (!Number.isFinite(n) || n < 0) out = '用法：!window <分钟>（0=不过期）';
          else { MIRROR_MIN = n; MIRROR_MS = n * 60 * 1000; out = `镜像窗口：${n === 0 ? '不过期' : n + ' 分钟'}`; }
        } else if (cmd === 'status') {
          out = [
            `workspace : ${WORKSPACE}`,
            `路由名    : ${reloadAlias()}`,
            `会话名    : ${sessionName || '(未用 /name)'}`,
            `镜像      : ${mirror ? '开' : '关'} / 模式 ${mirrorMode}`,
            `窗口剩余  : ${MIRROR_MS > 0 ? Math.max(0, Math.round((injectedUntil - Date.now()) / 1000)) + 's' : '不过期'}`,
            `端口      : ${bound ?? '(未起)'}`,
            `桥        : ${BRIDGE_URL}`,
          ].join('\n');
        } else {
          out = `未知命令 !${cmd}（!help 看列表）；pi 原生命令 /${cmd} 只能在终端里敲 ✗`;
        }
        await push(out);
        return { status: 200, body: { ok: true, command: cmd, handled: true } };
      }
      // 记下来源会话便于回推；但只接受形如 oc_+长串 的合法会话 id（防止测试/脏数据污染）
      if (typeof payload.chat_id === 'string' && /^oc_[A-Za-z0-9_]{10,}$/.test(payload.chat_id)) chatId = payload.chat_id;
      lastInjectedAt = Date.now();
      injectedUntil = lastInjectedAt + (MIRROR_MS > 0 ? MIRROR_MS : 365 * 24 * 3600 * 1000);        // 30 分钟内这轮对话都镜像回飞书
      // 扩展命令/技能/模板必须带 expandPromptTemplates 才会被派发；
      // 普通提问遇到忙碌 → 排成 **steer**（插入当前正在跑的任务，当前 turn 工具调用完、下次 LLM 调用前投递），
      //   而不是 followUp（等 agent 完全结束才投递 → 补充问题迟迟不并入，体验上像「没进主队列」✗）。
      //   pi deliverAs 语义（docs/extensions.md:1644）：steer=流式中排队,当前turn工具完即投; followUp=等agent完全结束。
      const sendOpts = { expandPromptTemplates: cmd.kind === 'command' };
      if (cmd.kind === 'text' && busy) {
        sendOpts.deliverAs = 'steer';        // ★ 并入主队列：补充问题插进当前任务，不等全部结束
        sendOpts.triggerTurn = true;         // 若 agent 恰好 idle，立即触发一轮（不空等）
      }
      pi.sendUserMessage(text, sendOpts);                  // ← 在「这个会话」里执行
      log(`已注入消息（${text.length} 字，来自飞书，${busy ? '排队(steer并入主队列)' : '立即'}；chat=${String(chatId).slice(0,12)}…）`);
      return { status: 200, body: { ok: true, injected: text.length, queued: busy, mode: busy ? 'steer' : 'immediate' } };
    } catch (e) {
      return { status: 500, body: { error: e.message } };
    }
  }

  // ② 入站：本地注入端点（feishu-bridge → 这里 → 本会话执行）
  try {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // ★ /health 里带上"我叫什么" —— 这样 agent 自己也能查（沙箱读不到 ~/.pi 的会话文件 ✗）
        //   字段：workspace / alias（@skills.xxx 里的 xxx）/ session（pi 的 /name）/ mode
        return res.end(
          JSON.stringify({
            ok: true,
            port: bound,
            mirror,
            mode: mirrorMode,
            workspace: WORKSPACE,
            alias: reloadAlias(),
            session: sessionName || null,
            autoName: autoName || null,
            mirrorWindowLeftSec: MIRROR_MS > 0 ? Math.max(0, Math.round((injectedUntil - Date.now()) / 1000)) : null,
            mirrorWindowMin: MIRROR_MIN,
            lastInjectedAt: lastInjectedAt ? new Date(lastInjectedAt).toISOString() : null,
            pid: process.pid,
            clientVersion: '20270101-A.9',   // ★ 滚动更新版本标记（A.9=collab默认关+图片LAN共享目录(/images自取)+端口占用防线+req.method修复；与A.8同串不同字节→按串区分字节）
            chatId: chatId ? chatId.slice(0, 12) + '…' : null,
          }),
        );
      }
      if (url.pathname === '/inject' && req.method === 'POST') {
        let body = '';
        req.on('data', (d) => { body += d; if (body.length > 200000) req.destroy(); });
        req.on('end', async () => {
          let payload = {};
          try { payload = JSON.parse(body || '{}'); } catch { /* 忽略 */ }

          // ★ Round B Step2（A.7，P0-1 杀）：远程投递必须带桥签名（桥私钥签密文）；
          //   token 仅限回环（本地工具 B-5 路径保留）。带签名但验不过 → 拒绝，不回退 token（fail-closed）。
          const _ra = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
          const _isLoopback = _ra === '127.0.0.1' || _ra === '::1';
          const _sig = String(payload.sig || '');
          let _sigOk = false;
          if (_sig) {
            const _trusted = loadTrustedBridgeKey();
            const _ts = Number(payload.ts || 0);
            const _win = Number(process.env.PI_SIG_TS_WINDOW_MS) || 24 * 3600 * 1000;
            if (!_trusted) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'bridge signature present but no trusted bridge key cached (TOFU) — check ~/.pi/feishu-bridge/bridge-key.pub' }));
            }
            if (!Number.isFinite(_ts) || _ts <= 0 || Math.abs(Date.now() - _ts) > _win) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'bridge signature ts out of window' }));
            }
            if (injectSeen.has(_sig)) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'bridge signature replay' }));
            }
            const _canon = `inject-v1\n${_ts}\n${String(payload.encrypted || '')}\n${String(payload.text || '')}`;
            const _v = crypto.createVerify('RSA-SHA256');
            _v.update(_canon, 'utf8');
            if (!_v.verify(_trusted, _sig, 'base64')) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'bad bridge signature (key mismatch or tampered)' }));
            }
            _sigOk = true;
            const _now = Date.now();
            injectSeen.set(_sig, _now + _win * 2);
            if (injectSeen.size > 5000) {
              for (const [k, e] of injectSeen) if (e < _now) injectSeen.delete(k);
              if (injectSeen.size > 5000) injectSeen.clear();
            }
          } else if (!_isLoopback) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'remote inject requires bridge signature (A.7+) — token accepted from loopback only' }));
          }
          
          // ★ 2026-12-30 修复：混合加解密（对称 AES-GCM 消息体 + RSA 包 AES 密钥）
          //   旧 bug1：判断 encrypted === true，但桥发的是 base64 字符串 → 永不解密
          //   旧 bug2：RSA 直接解密整个消息 → 长消息超 190 字节限制报 0308010C
          //   新格式：base64( encKey(256B) || iv(12B) || gcmTag(16B) || ciphertext )
          if (typeof payload.encrypted === 'string' && payload.encrypted && SSH_KEY_PAIR) {
            try {
              const crypto = await import('node:crypto');
              const blob = Buffer.from(payload.encrypted, 'base64');
              if (blob.length < 256 + 12 + 16) throw new Error('encrypted blob too short');
              const encKey = blob.subarray(0, 256);
              const iv = blob.subarray(256, 268);
              const tag = blob.subarray(268, 284);
              const ct = blob.subarray(284);
              const aesKey = crypto.privateDecrypt(
                { key: SSH_KEY_PAIR.privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
                encKey
              );
              const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
              decipher.setAuthTag(tag);
              const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
              payload = JSON.parse(plain.toString('utf8'));
              // ★ 2026-12-30 审计修复 P1：密文内的图片还原为顶层字段（下游消费 image_b64）
              if (payload.image && (payload.image.b64 || payload.image.name)) {
                payload.image_b64 = payload.image.b64 || '';
                payload.image_mime = payload.image.mime;
                payload.image_name = payload.image.name || '';
                delete payload.image;
              }
            } catch (e) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'decrypt failed: ' + e.message }));
            }
          }
          
          const text = String(payload.text || '').slice(0, 20000);
          // ★ Round B Step2（A.7）：验签通过的投递跳过 token 检查（签名强于共享秘密）；
          //   无签名 = 仅回环走 token（本地工具 B-5 路径保留），远程 token 投递已废（P0-1 杀）
          if (!_sigOk) {
            // ★ 2026-12-30 修复：支持 INJECT_TOKEN 回退（原来只检查环境变量，从未设置 → 一律 503）
            const expect = process.env.PI_FEISHU_INJECT_TOKEN || INJECT_TOKEN;
            // ★ BUG-02 修复：注入端点必须验 token
            if (!expect) {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'inject endpoint disabled: set PI_FEISHU_INJECT_TOKEN to enable' }));
            }
            // ★ 2026-12-30 审计低-3：常量时间比较（防时序侧信道）
            const _ta = Buffer.from(String(payload.token || ''));
            const _tb = Buffer.from(String(expect));
            if (_ta.length !== _tb.length || !crypto.timingSafeEqual(_ta, _tb)) {
              res.writeHead(401, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'bad inject token' }));
            }
          }
          if (!text) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'need {"text":"..."}' }));
          }
          const r = await deliverIncoming(text, payload);
          res.writeHead(r.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(r.body));
        });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found', routes: ['GET /health', 'POST /inject'] }));
    });
    const portFile = path.join(process.cwd(), '.pi', 'feishu-sync.port');   // 旧路径：只给桥/外部读取用
    const myPortFile = path.join(process.cwd(), '.pi', 'feishu-sync-ports', `${process.pid}.port`);   // 每会话一份（同 cwd 多会话不互撞）
    // 同一个 cwd 开两个会话时，两个实例会抢同一个旧端口文件 → 每 30s 互相覆盖刷日志 ✗
    // 规则：每会话写自己那份；旧文件只在「空 / 就是自己 / 超 90s 没更新」时才写
    function writePort(port) {
      try {
        fs.mkdirSync(path.dirname(myPortFile), { recursive: true });
        fs.writeFileSync(myPortFile, String(port));
      } catch {}
      try {
        let cur = '', ageMs = Infinity;
        try { cur = fs.readFileSync(portFile, 'utf8').trim(); ageMs = Date.now() - fs.statSync(portFile).mtimeMs; } catch {}
        if (cur !== String(port) && (!cur || ageMs > 90_000)) {
          fs.writeFileSync(portFile, String(port));
          log(`端口文件已写：${cur || '(空)'} → ${port}（${portFile}）`);
        }
      } catch {}
    }
  // ——— 会话登记表：让桥能按「工作区名」路由（飞书=管道，地址=工作区）———
  // 登记表必须**全局共享**（所有工作区都写这里），否则桥只能看到 cwd=库根 的那一个
  const regDir = process.env.PI_FEISHU_SESSIONS_DIR || path.join(os.homedir(), '.pi', 'feishu-sessions');
  const regFile = path.join(regDir, `${WORKSPACE}.${process.pid}.json`);
  function publish(port) {
    try { if (!sessionName) { const n = readSessionName(); if (n) sessionName = n; } reloadAlias();
      fs.mkdirSync(regDir, { recursive: true });
      fs.writeFileSync(regFile, JSON.stringify({
        workspace: WORKSPACE, alias: alias || null, cwd: process.cwd(), port, pid: process.pid,
        // session = pi 的会话名（/name 或自动名）→ 桥上 /who 能直接显示，不用扫 pi 的 sessions 目录
        session: sessionName || null, caps: null,
        startedAt: new Date().toISOString(), beat: Date.now(), mirror, mode: mirrorMode,
      }));
    } catch {}
  }
  process.on('exit', unpublish);
    sessionName = readSessionName();
    reloadAlias();
    // ★ 返回 Promise：resolve(true) 表示已真正 listen 成功且 bound 有效，
    //   调用方（尤其是 UDP 发现后的重绑）才能安全地 registerToBridge(bound) ✗→✓
    const tryListen = (port, attempt) => new Promise((resolve) => {
      const onError = (e) => {
        if (e.code === 'EADDRINUSE' && attempt < 5) {
          logErr(`端口 ${port} 被占（多半是 reload 前那个实例没释放），试 ${port + 1}`);
          tryListen(port + 1, attempt + 1).then(resolve);
        } else {
          logErr(`注入端点启动失败（${e.code || e.message}）—— 飞书命令将退回「另起 pi 进程」模式`);
          resolve(false);
        }
      };
      server.once('error', onError);
      // ★ 2026-12-25 绑定策略修正：默认绑 **0.0.0.0**（所有网卡）——
      //   原来桥在本机就绑 127.0.0.1，但启动时 BRIDGE_URL 还是默认 127.0.0.1，
      //   UDP 发现要到 1.5s 后才切到远端桥并 rebind；若桥在发现前已知道本机，
      //   登记的 injectUrl(LAN IP) 与实际绑定(127.0.0.1) 不一致 → 跨机 push 必失败 ✗
      //   0.0.0.0 则无论桥在本机/跨机都能投递；跨机时桥投递走局域网 IP（lanIp），
      //   本机时走 127.0.0.1，天然都通。显式 PI_FEISHU_INJECT_HOST 仍可覆盖（如只想绑内网）。
      const listenHost = (process.env.PI_FEISHU_INJECT_HOST || '').trim() || '0.0.0.0';
      server.listen(port, listenHost, () => {
        server.removeListener('error', onError);
        bound = port;
        writePort(port);
        log(`注入端点已就绪 http://${listenHost}:${port}/inject（配置: ${file || '未找到'}，镜像: ${mirror ? '开' : '关'}，端口已写入 ${portFile}）`);
        // 只在 listen 成功后发布/注册 —— 避免 bound 还是 null 或旧值时注册到错误地址
        publish(bound);
        // ★ 2026-12-27 别名恢复：本地没有别名文件 → 先从桥恢复，再注册（pi 重启不丢别名）
        //   注意：listen 回调不是 async，不能 await → 用 .then() 异步恢复，不阻塞注册
        if (!fs.existsSync(aliasFile)) {
          restoreAliasFromBridge().then(() => { reloadAlias(); registerToBridge(bound); }).catch(() => {});
        }
        reloadAlias();
        registerToBridge(bound);                         // 启动即注册（桥若不在，静默重试）
        startPullLoop();                                 // ★ pull 兜底：主动拉桥队列（桥回连局域网失败时靠它）
        // 自愈：每 30 秒刷新端口文件 —— pi 升级/重载后端口可能变化，文件必须跟着走
        if (!portBeat) {
          portBeat = setInterval(() => {
            if (!bound) return;
            publish(bound);                              // 心跳：让桥知道我还活着（按工作区路由用）
            registerToBridge(bound);                     // 心跳同时保活桥侧登记（60s 内必有一次）
            writePort(bound);                            // 端口文件（静默；只有真变化才写/记日志）
          }, 30_000);
          portBeat.unref?.();
        }
        resolve(true);
      });
    });
    tryListen(INJECT_PORT, 0);
    // 给"UDP 发现到远端桥"用：关掉重开，listenHost 会按新的 BRIDGE_URL 重新算（桥在远端 → 绑网卡地址）
    // ★ 防重入 + 等 server.close 真正完成 + 等新 listen 回调完成才 resolve；
    //   原实现 server.close 异步且立刻 return true，调用方拿旧 bound 注册 → 桥上登记到 LAN IP 但实际绑 127.0.0.1 ✗
    let rebinding = null;
    rebindToLan = () => {
      if (rebinding) return rebinding;
      rebinding = new Promise((resolve) => {
        try {
          const keepPort = bound || INJECT_PORT;
          bound = null;
          server.closeIdleConnections?.();   // 不等 keep-alive 空闲连接，否则 close 回调可能被拖住
          server.close(() => { tryListen(keepPort, 0).then(resolve); });
        } catch { resolve(false); }
      }).finally(() => { rebinding = null; });
      return rebinding;
    };
    // reload/退出时必须释放端口，否则下一次 reload 的新实例抢不到
    pi.on('session_shutdown', async () => {
      try { pullStop = true; } catch {}   // 停 pull 轮询（reload 后旧实例别再拉）
      try { clearInterval(collabTimer); } catch {}   // ★ B-12 修复：旧实例的协作巡检定时器必须停，否则 N 次 reload = N 个定时器并行扫（刷屏+泄漏）
      try { if (portBeat) clearInterval(portBeat); portBeat = null; } catch {}   // ★ 不清会让 reload 后的旧实例继续每 30s 抢写端口文件
      try { unpublish(); unregisterFromBridge(); try { fs.unlinkSync(myPortFile); } catch {} server.closeAllConnections?.(); server.close(); log('注入端点已关闭（释放端口 + 注销登记）'); } catch {}
    });
  } catch (e) {
    logErr(`无法启动注入端点: ${e.message}`);
  }

  // ②b 自我重载：注入端点拿到 /reload 后用它派发到这里 ——
  //    只有扩展命令的 handler 才拿得到 command ctx（里面有 reload()），HTTP 回调里没有
  logErr(`[diag] 扩展执行到 registerCommand 区（pid=${process.pid}）——若看到这行但 /feishu-sync 仍进对话，说明命令注册后未被 pi 派发`);
  try {
    pi.registerCommand('reload-self', {
      description: '重载扩展/资源（等价于终端里跑 /reload）；给注入端点用',
      handler: async (_args, ctx) => {
        log('收到 /reload-self → 重载扩展');
        pendingReload = false; // 真正执行了 → 取消 settled 兜底，防双重 reload
        await ctx.reload();
      },
    });
  } catch (e) {
    log(`注册 reload-self 失败: ${e.message}`);
  }

  // ②c /switch：列出当前目录的会话 + 切换（注入端点没有 UI 上下文，用 sendUserMessage 派发到这里）
  //    用户问：/resume 为什么不可以 → 因为它是 UI/RPC 层命令；这里用扩展命令 + ctx.switchSession 实现等价能力
  try {
    pi.registerCommand('switch', {
      description: '切换会话：/switch（列出）或 /switch <序号|名字>（切换）',
      handler: async (args, ctx) => {
        const arg = String(args || '').trim();
        // ★ 2026-12-27 结果主动推回飞书：handler 的 return 只进 pi 会话流，
        //   飞书看不到 → 用 sendText（走桥 /send）把结果推回手机
        const push = async (msg) => {
          try { await sendText(String(msg)); } catch (e) { log(`/switch 推飞书失败：${e.message}`); }
          return msg;
        };
        // 列会话（★ SessionManager 已在顶部静态 import，这里直接用）
        let sessions = [];
        try {
          sessions = await SessionManager.list(ctx.cwd);
        } catch (e) {
          return push(`列会话失败：${e.message}`);
        }
        if (!sessions.length) return push('当前目录没有历史会话。');
        if (!arg) {
          // ★ 2026-12-27 显示 name 或 firstMessage（别用 path 末段 UUID，人没法看）
          //   pi 原生 /resume 的逻辑：有 session_info.name 显示 name，否则显示首条消息
          const lines = sessions.slice(0, 15).map((s, i) => {
            const label = s.name || String(s.firstMessage || '').slice(0, 30).replace(/\s+/g, ' ').trim() || '(未命名)';
            const age = s.modified ? `${Math.round((Date.now() - new Date(s.modified).getTime()) / 1000)}s 前` : '';
            return `${i + 1}. ${label}  ${age}  (${s.messageCount || 0}条)`;
          });
          return push(`会话列表（${sessions.length} 个）：\n${lines.join('\n')}\n\n切换：/switch <序号或名字>`);
        }
        // 切换：序号或名字（★ 2026-12-27 支持 name / firstMessage 前缀匹配）
        let target = null;
        const n = Number(arg);
        if (Number.isFinite(n) && n >= 1 && n <= sessions.length) target = sessions[n - 1];
        else {
          const a = arg.toLowerCase();
          target = sessions.find((s) =>
            (s.name || '').toLowerCase() === a ||                      // name 精确
            String(s.firstMessage || '').toLowerCase().startsWith(a) || // firstMessage 前缀
            (s.path || '').includes(a));                               // path 包含
        }
        if (!target) return push(`没找到会话「${arg}」。/switch 看列表。`);
        try {
          await ctx.switchSession(target.path, {
            withSession: async (nctx) => {
              nctx.ui?.notify?.(`已切换到：${target.name || target.path}`, 'info');
            },
          });
          return push(`已切换会话：${target.name || target.path}`);
        } catch (e) {
          return push(`切换失败：${e.message}`);
        }
      },
    });
  } catch (e) {
    log(`注册 switch 失败: ${e.message}`);
  }

  // ③ 命令：/feishu-sync on|off|ping|chat <oc_...>
  try {
    pi.registerCommand('feishu-sync', {
      description: '飞书同步：on | off | ping | mode all|feishu | chat <oc_...>（不带参数显示状态）',
      // 注意：官方字段名是 handler（不是 execute）
      handler: async (args, ctx) => {
        const rawCmdArgs = String(args || '').trim();
        const [sub, val] = rawCmdArgs.split(/\s+/);
        // ★ 2026-12-30 修复：send/collab/reply 子分支必须剥掉子命令名再切参数。
        //   原 bug：分支里 String(args).split() 的 args 含子命令名 → toWs="collab"/"send"、
        //   collabId="reply" → 桥报 target workspace 'collab' not found ✗（三个分支从未跑通）
        const rest = rawCmdArgs.slice(sub ? sub.length : 0).trim();
        // 顺手刷新会话名（`/name` 改过之后别名要跟着变 ✓）
        const nmNow = readSessionName(ctx);
        if (nmNow && nmNow !== sessionName) { sessionName = nmNow; reloadAlias(); registerToBridge(bound); }
        let out;
        try {
          if (sub === 'on') { mirror = true; out = '飞书镜像：开'; }
          else if (sub === 'mode') { mirrorMode = (val === 'all' ? 'all' : 'feishu'); out = `镜像模式：${mirrorMode}（feishu=只推飞书触发的；all=全推）`; }
          else if (sub === 'off') { mirror = false; out = '飞书镜像：关'; }
          else if (sub === 'chat') { chatId = val || chatId; out = `回推会话：${chatId}`; }
          else if (sub === 'alias') {
            if (!val) {
              const cur = reloadAlias();
              out = cur ? `当前别名：${cur}（飞书里发 @${cur} 就能点到这个会话）` : '当前别名：（无）—— 用 /feishu-sync alias <名字> 设一个（≤4 中文，语音友好）';
            }
            else {
              // ★ P1-1a：别名 ≤4 个中文字符（语音友好，免 @ 弹窗对号入座）
              const aliasVal = String(val).trim();
              const charCount = [...aliasVal].length;  // 用展开算真实字符数（中文/emoji 正确）
              if (charCount > 4) {
                out = `别名太长：「${aliasVal}」有 ${charCount} 个字符，建议 ≤4 个中文（语音友好）。例如：小红、小黄、老张`;
              } else {
              try { fs.mkdirSync(aliasDir, { recursive: true }); }
              catch (e) { out = `别名目录建不了（${e.code}）：${aliasDir}`; throw e; }
              fs.writeFileSync(aliasFile, aliasVal);
              reloadAlias();
              saveAliasToBridge(alias).catch(() => {});   // ★ 别名持久化到桥
              out = `别名已设：${alias}（飞书里发 @${alias} 或直接发 ${aliasVal} 任务 免@对号入座 ✓）`;
              registerToBridge(bound);
              }
            }
          }
          else if (sub === 'send') {
            // ★ 2026-12-30 新增：pi-to-pi 消息发送
            //   用法：/feishu-sync send <workspace> <message>
            //   例：/feishu-sync send 小明 你好
            const [toWs, ...msgParts] = rest.split(/\s+/);
            if (!toWs || msgParts.length === 0) {
              out = '用法：/feishu-sync send <workspace> <message>\n例：/feishu-sync send 小明 你好';
            } else {
              const msg = msgParts.join(' ');
              try {
                const result = await sendToPi(toWs, msg, chatId);
                if (result.ok) {
                  out = `✅ 消息已发送到 ${toWs}${result.reply ? '\n回复：' + result.reply : ''}`;
                } else {
                  out = `❌ 发送失败：${result.error}`;
                }
              } catch (e) {
                out = `❌ 发送异常：${e.message}`;
              }
            }
          }
          else if (sub === 'collab') {
            // ★ 2026-12-30 新增：pi 协作模式（v2：目标驱动结束）
            //   用法：/feishu-sync collab <目标[:端口]> <任务> [goal:<完成标准>]
            //   回复到达 ≠ 完成：对照 goal 评估，达成 collab-done / 未达成 collab-followup 继续
            const [toWs, ...taskParts] = rest.split(/\s+/);
            if (!toWs || taskParts.length === 0) {
              out = '用法：/feishu-sync collab <目标[:端口]> <任务> [goal:<完成标准>]\n例：/feishu-sync collab temp:8903 分析日志 goal:列出全部异常点\n\n协作模式：pi A 发起，pi B 处理并回复；回复到达后对照目标评估——达成 → collab-done，未达成 → collab-followup 继续（不确定=不停）';
            } else {
              // ★ 目标后缀：任务文本以「 goal:<标准>」结尾（目标驱动结束标志）
              const taskAll = taskParts.join(' ');
              let task = taskAll;
              let goal = '';
              const gm = /\s+goal[:：]\s*([\s\S]+)$/.exec(taskAll);
              if (gm) { goal = gm[1].trim(); task = taskAll.slice(0, gm.index).trim(); }
              if (!task) {
                out = '任务正文为空（goal: 前面的文字才是任务）\n用法：/feishu-sync collab <目标[:端口]> <任务> goal:<完成标准>';
              } else if (!collabEnabled) {
              out = 'collab 默认关闭（防上下文污染）。确需发起协作：先 /feishu-sync collab-on 打开，再 /feishu-sync collab <目标[:端口]> <任务> goal:<完成标准>';
            } else try {
                const collabId = `collab_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
                // ★ 嵌入自身端口（ws:port）：对方回复时精确制导，同名 workspace 不投错
                const fromWs = bound ? `${WORKSPACE}:${bound}` : WORKSPACE;
                // 目标随消息进正文（[GOAL]/[TASK] 分隔）→ 对方格式化器拆出「完成标准」
                const body = goal ? `[GOAL] ${goal}\n[TASK]\n${task}` : task;
                const collabMsg = `[COLLAB:${collabId}:FROM:${fromWs}] ${body}`;
                const result = await sendToPi(toWs, collabMsg, chatId);
                if (result.ok) {
                  collabTrack(collabId, toWs, task, goal);   // ★ 登记（含目标）→ 只有关闭命令才结束
                  out = `✅ 协作请求已发送到 ${toWs}\n任务 ID: ${collabId}${goal ? `\n目标: ${goal}` : '\n目标:（未指定）'}\n对方 pi 已收到明确的任务指令，完成后会自动回送结果。\n结果到达后对照目标评估：达成 → /feishu-sync collab-done ${collabId}；未达成 → /feishu-sync collab-followup ${collabId} <反馈>；不确定=当未达成，继续。`;
                } else {
                  out = `❌ 协作请求失败：${result.error}`;
                }
              } catch (e) {
                out = `❌ 协作异常：${e.message}`;
              }
            }
          }
          else if (sub === 'reply') {
            // ★ 2026-12-30 新增：回复协作请求
            //   用法：/feishu-sync reply <collab_id> <from_workspace> <result>
            //   pi B 处理完协作请求后，回送结果给 pi A
            //   例：/feishu-sync reply collab_xxx AIgateway 分析完成，建议如下...
            const [collabId, fromWs, ...resultParts] = rest.split(/\s+/);
            if (!collabId || !fromWs || resultParts.length === 0) {
              out = '用法：/feishu-sync reply <collab_id> <from_workspace> <result>\n例：/feishu-sync reply collab_xxx AIgateway 分析完成，建议如下...';
            } else {
              const result = resultParts.join(' ');
              try {
                // 发送回复给原始的发送方
                const replyMsg = `[REPLY:${collabId}] ${result}`;
                const sendResult = await sendToPi(fromWs, replyMsg, chatId);
                if (sendResult.ok) {
                  out = `✅ 回复已发送到 ${fromWs}\n任务 ID: ${collabId}`;
                } else {
                  out = `❌ 回复发送失败：${sendResult.error}`;
                }
              } catch (e) {
                out = `❌ 回复异常：${e.message}`;
              }
            }
          }
          else if (sub === 'collab-followup') {
            // ★ 目标驱动循环：同一任务 ID 追加反馈（对方收到后继续改进并再次回复）
            const [cid, ...fbParts] = rest.split(/\s+/);
            const fb = fbParts.join(' ');
            if (!cid || !fb) out = '用法：/feishu-sync collab-followup <collab_id> <反馈内容>';
            else {
              const e = collabState.get(cid);
              if (!e) out = `没有 ${cid} 的状态（/reload 后内存态丢失？重新用 collab 发起）`;
              else if (e.status === 'done' || e.status === 'cancelled') out = `${cid} 已关闭（${e.status}），不能再追问`;
              else {
                const r = await sendToPi(e.to, `[COLLAB-FOLLOWUP:${cid}:FROM:${bound ? `${WORKSPACE}:${bound}` : WORKSPACE}] ${fb}`, chatId);
                if (r.ok) {
                  e.rounds += 1; e.status = 'pending'; e.lastEventAt = Date.now(); e.remindedAt = 0;
                  out = `✅ 第 ${e.rounds} 轮反馈已发给 ${e.to}，等待对方回复…`;
                } else out = `❌ 反馈发送失败：${r.error}`;
              }
            }
          }
          else if (sub === 'collab-done') {
            // ★ 唯一正常关闭路径：显式声明目标已达成
            const cid = rest.split(/\s+/)[0];
            const e = cid && collabState.get(cid);
            if (!e) out = cid ? `没有 ${cid} 的状态` : '用法：/feishu-sync collab-done <collab_id>';
            else if (e.status === 'done') out = `${cid} 已关闭`;
            else if (e.status === 'cancelled') out = `${cid} 已被取消，不能再标完成`;
            else { e.status = 'done'; e.lastEventAt = Date.now(); out = `✅ 协作 ${cid} 按目标达成关闭（目标: ${e.goal || '未指定'}）`; }
          }
          else if (sub === 'collab-cancel') {
            // ★ 唯一放弃路径：显式取消（之后不再提醒）
            const cid = rest.split(/\s+/)[0];
            const e = cid && collabState.get(cid);
            if (!e) out = cid ? `没有 ${cid} 的状态` : '用法：/feishu-sync collab-cancel <collab_id>';
            else if (e.status === 'done') out = `${cid} 已完成，不能取消`;
            else { e.status = 'cancelled'; e.lastEventAt = Date.now(); out = `协作 ${cid} 已取消（不再提醒）`; }
          }
          else if (sub === 'collab-on') {
            collabEnabled = true; out = `✅ collab 已打开（仅本会话，内存态；/reload 后回到默认关闭）。存量任务记录：${collabState.size} 条`;
          }
          else if (sub === 'collab-off') {
            collabEnabled = false; out = `🚫 collab 已关闭：入站协作消息将拒收不注入、巡检提醒暂停；存量任务状态保留：${collabState.size} 条`;
          }
          else if (sub === 'collab-status') {
            // ★ 2026-12-30 新增：查看协作任务状态
            if (!collabState.size) out = '没有协作任务记录（内存态，/reload 后清空）';
            else {
              const lines = [`协作任务（目标驱动：只认 collab-done/cancel 关闭；${COLLAB_TIMEOUT_MIN} 分钟未动 → 提醒）：`];
              for (const e of collabState.values()) {
                const idleMin = Math.round((Date.now() - e.lastEventAt) / 60000);
                const stMap = { pending: `⏳ 等回复 ${idleMin}min`, 'awaiting-eval': `🔍 待评估 R${e.rounds} ${idleMin}min`, done: '✅ 已完成', cancelled: '🚫 已取消' };
                lines.push(`  ${stMap[e.status] || e.status}  ${e.id}${e.goal ? `  目标:${String(e.goal).slice(0, 24)}` : ''}  → ${e.to}`);
              }
              out = lines.join('\n');
            }
          }
          else if (sub === 'name') { sessionName = String(val || '').trim(); reloadAlias(); out = `会话名：${sessionName || '(空)'} → 别名 ${alias}`; }
          else if (sub === 'aliases') {
            // ★ P1-3：列本机会话所有别名 + 冲突检测
            const lines = [];
            try {
              const files = fs.readdirSync(aliasDir).filter((f) => /^\d+$/.test(f));
              const seen = new Map();  // alias → [pid...]
              for (const f of files) {
                try {
                  const a = fs.readFileSync(path.join(aliasDir, f), 'utf8').trim();
                  if (!a) continue;
                  if (!seen.has(a)) seen.set(a, []);
                  seen.get(a).push(f);
                } catch {}
              }
              lines.push(`本机别名（${seen.size} 个）：`);
              for (const [a, pids] of seen) {
                const conflict = pids.length > 1 ? ' ⚠️冲突(' + pids.join(',') + ')' : '';
                lines.push(`  @${a}${conflict}`);
              }
              if (seen.size === 0) lines.push('  （未设任何别名；用 /feishu-sync alias 小红 设一个）');
            } catch (e) { lines.push(`  读别名录失败：${e.message}`); }
            out = lines.join('\n');
          }
          else if (sub === 'ping') { await sendText(`[${WORKSPACE}] 同步测试 ${hhmmss()}（来自 ${process.cwd()}）`); out = `已推送一条测试消息到飞书 ✅（前缀 [${WORKSPACE}]，本地时间 ${hhmmss()}）`; }
          // ★ /feishu-rename 转发到 alias（用户问"怎么改名"——改名=重设别名，无独立 rename 逻辑）
          else if (sub === 'rename') {
            if (!val) out = `改名=重设别名。用法：/feishu-sync rename 小红（≤4中文）。当前别名：${reloadAlias()}`;
            else {
              const aliasVal = String(val).trim();
              const charCount = [...aliasVal].length;
              if (charCount > 4) out = `别名太长：「${aliasVal}」有 ${charCount} 字符，建议 ≤4 中文（语音友好）。例：小红、小黄`;
              else {
                try { fs.mkdirSync(aliasDir, { recursive: true }); } catch (e) { out = `别名目录建不了（${e.code}）：${aliasDir}`; throw e; }
                fs.writeFileSync(aliasFile, aliasVal);
                reloadAlias();
                saveAliasToBridge(alias).catch(() => {});   // ★ 别名持久化到桥
                out = `改名完成：${alias}（飞书发 ${aliasVal} 任务 免@对号入座 ✓）`;
                registerToBridge(bound);
              }
            }
          }
          else out = `镜像=${mirror ? '开' : '关'} 模式=${mirrorMode} chat=${chatId || '(未设)'} 注入端口=${bound ?? INJECT_PORT} 配置=${file ? '已加载' : '(未找到)'}`;
        } catch (e) {
          out = `失败: ${e.message}`;
        }
        try { ctx?.ui?.notify?.(out, 'info'); } catch {}
        return out;
      },
    });
  } catch (e) {
    log(`注册命令失败: ${e.message}`);
  }
}
