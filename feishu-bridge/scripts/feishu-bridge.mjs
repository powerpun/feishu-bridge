#!/usr/bin/env node
// 飞书遥控 pi —— 手机上给机器人发消息 → 本机跑 pi → 卡片回结果。
//
// 设计要点（与 feishu-bridge 同一套纪律）：
//   1. 零手工后台操作：--login 用官方 registerApp 扫码建应用，appId/appSecret 自动落盘。
//   2. 凭据只存 .secrets/feishu.json（pack.sh 排除 .secrets，永不进存档）。
//   3. 白名单：只响应 allow 里的 open_id；陌生人发消息只回它的 open_id，不执行任何东西。
//   4. 3 秒内 ACK：飞书长连接要求 3 秒处理完，这里只入队立刻返回，pi 在后台串行跑。
//   5. 串行队列：同一时间只跑一个 pi，防止并发打架；队列上限 3。
//   6. 长答案用 markdown 卡片分段回（代码块渲染好看），卡片失败回退纯文本。
//
// usage:
//   node feishu-bridge.mjs --setup    # 安装官方 SDK 到 scripts/im-bridge-deps（由 feishu-bridge.sh 调）
//   node feishu-bridge.mjs --login    # 扫码建应用，凭据写入 .secrets/feishu.json
//   node feishu-bridge.mjs --run      # 常驻运行（feishu-bridge.sh --start 会这样调）
//
// 机器人指令：
//   /ping   /status   /help      其它任意文本 → 交给 pi 跑

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DISCOVERY_PORT, HTTP_PORT, matchSession, probeBridge, startDiscoveryResponder, startHttp, hybridEncrypt, signCanonical, injectCanonical } from './bridge-lan.mjs';
import { createConfigHandler } from './web-config.mjs';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile, spawnSync, execFileSync } from 'node:child_process';
import dns from 'node:dns';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HERE = path.resolve(__dirname, '..');            // feishu-bridge/
// 工作区根（pi 的工作目录）：向上找带 up.sh / agent-up.sh / .pi/feishu-sessions 标记的目录
// 注意：不能用固定层数 —— skill 可能装在 <工作区>/.pi/skills/<name>（3 层）或别处（不同层数）
function findWorkspaceRoot(start) {
  let d = start;
  for (let i = 0; i < 8; i++) {
    for (const marker of ['up.sh', 'agent-up.sh']) {
      try { if (fs.existsSync(path.join(d, marker))) return d; } catch {}
    }
    try { if (fs.existsSync(path.join(d, '.pi', 'feishu-sessions'))) return d; } catch {}
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return path.resolve(start, '..', '..', '..');   // 兜底：<root>/.pi/skills/<skill>/scripts → <root>
}
const SKILLS_ROOT = findWorkspaceRoot(HERE);
const SECRETS = path.join(HERE, '.secrets');
const CONFIG = path.join(SECRETS, 'feishu.json');

const TIMEOUT_MS = Number(process.env.IM_BRIDGE_TIMEOUT || 900_000);
const CHUNK = 3500;
const QUEUE_MAX = 3;

// 本地时间（原来用 toISOString = UTC，和 supervisor 的 date +%T 不一致 ✗）
const log = (...a) => console.error(new Date().toLocaleTimeString('en-GB', { hour12: false }), ...a);

// ★ Round B Step2（P0-1，用户拍板 2026-12-30「两步都做」）：桥身份密钥对——client TOFU 缓存公钥并验投递签名，
//   替代 INJECT_TOKEN 明文过网。落盘 .secrets（不入库），指纹打日志供用户 TOFU 核对。
function loadOrCreateBridgeKey() {
  const privFile = path.join(SECRETS, 'bridge-key');
  const pubFile = path.join(SECRETS, 'bridge-key.pub');
  try {
    const publicKeyPem = fs.readFileSync(pubFile, 'utf8');
    const privateKey = crypto.createPrivateKey(fs.readFileSync(privFile, 'utf8'));
    const pub = crypto.createPublicKey(publicKeyPem);
    if (pub.asymmetricKeyType === 'rsa' && (pub.asymmetricKeyDetails?.modulusLength || 0) === 2048) {
      return { privateKey, publicKeyPem };
    }
    log('⚠️ bridge-key 非 2048 位 RSA——重新生成（全部 client 需重新 TOFU：删 ~/.pi/feishu-bridge/bridge-key.pub）');
  } catch { /* 不存在或损坏 → 生成 */ }
  fs.mkdirSync(SECRETS, { recursive: true });
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  fs.writeFileSync(privFile, privateKey, { mode: 0o600 });
  fs.writeFileSync(pubFile, publicKey, { mode: 0o644 });
  try { fs.chmodSync(privFile, 0o600); } catch {}
  log('已生成新桥身份密钥对 .secrets/bridge-key{,.pub}');
  return { privateKey: crypto.createPrivateKey(privateKey), publicKeyPem: publicKey };
}
const BRIDGE_KEY = loadOrCreateBridgeKey();
log(`桥身份公钥指纹 SHA256:${crypto.createHash('sha256').update(BRIDGE_KEY.publicKeyPem).digest('hex')}（供 client TOFU 核对）`);

// pi 可执行文件：优先 $PI_BIN → PATH → ~/.pi/agent/bin/pi（launchd/ssh 环境下 PATH 常常没有它）
const PI_BIN = process.env.PI_BIN
  || (() => { try { return execFileSync('sh', ['-c', 'command -v pi'], { encoding: 'utf8' }).trim(); } catch { return ''; } })()
  || path.join(os.homedir(), '.pi', 'agent', 'bin', 'pi');

// 心跳文件：任何进程都能据此判断「桥是否在跑」（比 kill -0 可靠，沙箱里也能读）
const HEARTBEAT = () => path.join(SECRETS, 'im-bridge.heartbeat');
function beat() { try { fs.writeFileSync(HEARTBEAT(), String(Date.now())); } catch {} }

function depsDir() {
  // 依赖不放进 skill（避免 40MB 体积）：默认放用户缓存，随时可删，下次自动重下
  return process.env.IM_BRIDGE_DEPS
    || path.join(os.homedir(), '.cache', 'feishu-bridge', 'im-bridge-deps');
}

function tryLoad(cache) {
  try {
    return createRequire(path.join(cache, 'noop.js'))('@larksuiteoapi/node-sdk');
  } catch {
    return null;
  }
}

const LARK_SDK_SPEC = '@larksuiteoapi/node-sdk@1.78.0'; // 锁定版本，禁止 @latest

function npmInstall(cache, spec) {
  log(`自动下载依赖：npm install --prefix ${cache} ${spec}`);
  fs.mkdirSync(cache, { recursive: true });
  const r = spawnSync('npm', ['install', '--prefix', cache, '--no-fund', '--no-audit', spec], { stdio: 'inherit' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`npm install 失败（退出码 ${r.status}）`);
}

/** 需要时自动下载官方 SDK —— 「能下载的就不保存」；随时可删缓存，下次自动重下。 */
function requireLark() {
  const cache = depsDir();
  const forceUpdate = process.argv.includes('--update');
  let lark = forceUpdate ? null : tryLoad(cache);
  if (!lark) {
    // ★ 沙箱里（pi 的 bash 工具）读不到 ~/.cache，也连不了 npm → 直接说清楚，别去 npm install 干等 ✗
    //   真机案例 2026-12-04：agent 在沙箱里跑 --restart → 老桥被杀、新桥卡在 npm install → 桥没了
    if (process.env.PI_SEATBELT_PROFILE || process.env.PI_CODING_AGENT) {
      console.error(
        [
          '✗ 飞书 SDK 加载失败，而且现在处在 pi 的沙箱里（读不到 ~/.cache，也没有外网）。',
          `  依赖目录：${cache}`,
          '  不要在 agent 里启停飞书桥 —— 请在你自己的 Terminal 里跑：',
          '    bash .pi/skills/feishu-bridge/scripts/feishu-bridge.sh --start',
        ].join('\n'),
      );
      process.exit(3);
    }
    try {
      npmInstall(cache, LARK_SDK_SPEC);
    } catch (e) {
      console.error(`error: 无法自动安装飞书 SDK（${e.message}）`);
      console.error('  离线环境可手动：npm install --prefix ' + cache + ' @larksuiteoapi/node-sdk');
      console.error('  或指定已有目录：IM_BRIDGE_DEPS=/path/to/deps');
      process.exit(1);
    }
    lark = tryLoad(cache);
    if (!lark) { console.error('error: 安装后仍无法加载 SDK'); process.exit(1); }
    try { fs.writeFileSync(path.join(cache, '.installed-at'), new Date().toISOString()); } catch {}
  }
  return lark;
}

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG, 'utf8')); }
  catch { return {}; }
}
function saveConfig(cfg) {
  fs.mkdirSync(SECRETS, { recursive: true });
  // ★ 审计 P1-2a 修复：feishu.json 含 appSecret → 必须 600。writeFileSync 的 mode 只对新创建生效，已存在文件补 chmod
  fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(CONFIG, 0o600); } catch { /* best effort */ }
}


/* ---------------- 会话登记表：飞书是管道，地址=工作区名 ---------------- */
// 登记表：全局共享目录优先（所有工作区都写这里）；兼容早期的库内目录
const REG_DIRS = () => [
  process.env.PI_FEISHU_SESSIONS_DIR,
  path.join(os.homedir(), '.pi', 'feishu-sessions'),
  path.join(SKILLS_ROOT, '.pi', 'feishu-sessions'),
].filter(Boolean);

function liveSessions(maxAgeMs = 120_000) {
  const byKey = new Map();
  for (const dir of REG_DIRS()) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
        if (!j || typeof j.beat !== 'number') continue;
        if (Date.now() - j.beat >= maxAgeMs) continue;
        const key = `${j.workspace}:${j.pid}`;
        if (!byKey.has(key) || byKey.get(key).beat < j.beat) byKey.set(key, j);  // 同一会话取最新
      } catch { /* 跳过坏文件 */ }
    }
  }
  return [...byKey.values()].sort((a, b) => b.beat - a.beat);
}

/** 桥是 pi 之外独立进程 → 可以直接读 pi 自己的 sessions 目录，拿到「会话名 + 目录 + 最近活跃」
 *  这样**没注册上来的 pi 会话**（老扩展/没装扩展/刚启动）也能在 /who 里看到 ✓
 *  注意：只能读**桥自己这台机器**的；别机的文件系统它看不到（那部分靠 /register）。 */
function scanPiSessions(maxAgeMs = 24 * 60 * 60 * 1000) {
  const base = process.env.PI_SESSIONS_DIR || path.join(os.homedir(), '.pi', 'agent', 'sessions');
  const out = [];
  try {
    for (const d of fs.readdirSync(base)) {
      const dir = path.join(base, d);
      try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.jsonl')) continue;
        const fp = path.join(dir, f);
        let st;
        try { st = fs.statSync(fp); } catch { continue; }
        if (Date.now() - st.mtimeMs > maxAgeMs) continue;
        let name = '';
        try {
          const lines = fs.readFileSync(fp, 'utf8').split('\n');
          for (let i = lines.length - 1; i >= 0 && !name; i--) {
            const m = /"name"\s*:\s*"([^"]{1,64})"/.exec(lines[i] || '');
            if (m) name = m[1];
          }
        } catch { /* 读不到名字 */ }
        // 目录名是 cwd 转义来的：--path-to-skills-- → /path/to/skills（仅展示用，可能有歧义）
        const guessCwd = '/' + d.replace(/^-+|-+$/g, '').replace(/--/g, '/').replace(/-/g, '/');
        out.push({ name: name || '(未命名)', cwd: guessCwd, file: f, ageSec: Math.round((Date.now() - st.mtimeMs) / 1000) });
      }
    }
  } catch { /* 没有 sessions 目录就算了 */ }
  out.sort((a, b) => a.ageSec - b.ageSec);
  return out.slice(0, 8);
}

/** 本机会话 + 局域网已注册 agent 合并展示（跨机也能看见）
 *  注意：lanAgents 是 startBridge 里的局部变量 → 必须由调用方传进来（模块级函数拿不到，会 ReferenceError ✗） */
function fmtAll(lanEntries = []) {
  const local = liveSessions();
  const localWs = new Set(local.map((s) => String(s.workspace)));
  // ★ 2026-12-28 key 改 ip:port：workspace 名从 v.workspace 取（显示用纯名）
  const remote = (lanEntries || []).filter(([ipPort, v]) => !localWs.has(String(v.workspace || ipPort)));
  const out = [];
  if (local.length) out.push('【本机】\n' + fmtSessions(local));
  if (remote.length) {
    out.push('【局域网】\n' + remote.map(([ipPort, v]) => {
      const caps = Array.isArray(v.caps) && v.caps.length ? v.caps.join('/') : '-';
      const age = v.at ? `${Math.round((Date.now() - v.at) / 1000)}s 前` : '?';
      const alias = v.alias ? `别名=${v.alias}  ` : '';
      const ws = v.workspace || ipPort;
      return `@${ws}  ${alias}${v.injectUrl}  能力=${caps}  心跳 ${age}`;
    }).join('\n'));
  }
  // ③ 桥直读 pi 的 sessions 目录（没注册上来的也能看见）
  const scanned = scanPiSessions().filter((x) =>
    !local.some((s) => String(s.cwd || '').replace(/\\/g, '/').replace(/\/+$/, '') === x.cwd.replace(/\/+$/, '')
      && String(s.session || '') === x.name));
  if (scanned.length) {
    out.push('【pi 会话文件】（桥直读，未注册的也在）\n' + scanned
      .map((x) => `${x.name}  ${x.ageSec}s 前活跃  ${x.cwd}`).join('\n'));
  }
  if (!out.length) return fmtSessions([]);
  return out.join('\n\n');
}

function fmtSessions(list) {
  if (!list.length) return '（当前没有活着的 pi 会话：先用 up.sh 起服务，并在 pi 里 /reload）';
  const rows = list.map((s) => {
    // ★ 2026-12-27 用户要求：没别名显示"（无）"，别用 <workspace>.bash / .NUL 冒充
    const raw = String(s.alias || '');
    const shortName = raw.includes('.') ? raw.slice(raw.indexOf('.') + 1) : raw;
    const name = (!shortName || /^\d+$/.test(shortName)) ? '（无）' : shortName;
    const tag = name === '（无）' ? '（未设别名 → /feishu-sync alias <名字>）' : '';
    return `@${name}${tag}  ${s.session ? '名=' + s.session + '  ' : ''}端口 ${s.port}  ${Math.round((Date.now() - s.beat) / 1000)}s 前心跳  ${s.cwd}`;
  });
  return rows.join('\n');
}

/** 路由：`@名字 问题` → 名字匹配 workspace/cwd；无前缀 → 心跳最新的会话
 *  ★ P1-0b：extraSessions = 跨机 lanAgents 转成的 session 形状（{workspace,alias,cwd,port}），
 *    合并进匹配源 → 手机 @别名 能命中跨机会话（之前只查本机 liveSessions ✗） */
// ★ F1/F2（2026-12-31 用户实测错投）：离线墓碑——摘除时记录同名/别名；歧义判定必须计入离线注册。
//   用户规则：「无法送达就汇报无法送达，不能发错窗口」→ 活+离线同名=歧义候选；仅离线=明确报无法送达。
const agentTombstones = new Map();
function recordTombstone(ipPort, v) {
  agentTombstones.set(ipPort, { ipPort, workspace: v.workspace || '', alias: v.alias || '', injectUrl: v.injectUrl || '', port: String(v.injectUrl || '').match(/:(\d+)/)?.[1] || '', lastSeen: Date.now() });
}
function tombstoneMatches(word) {
  const w = String(word || '').toLowerCase();
  const hits = [];
  for (const t of agentTombstones.values()) {
    const a = String(t.alias || '').toLowerCase();
    const short = a.includes('.') ? a.slice(a.indexOf('.') + 1) : a;
    const ws = String(t.workspace || '').toLowerCase();
    if (ws === w || a === w || (short && short === w)) hits.push(t);
  }
  return hits;
}
function mergeTombstones(live) {
  const out = [...live];
  const seen = new Set(live.map((s) => String(s.workspace || '') + ':' + String(s.port || '')));
  for (const [ipPort, t] of agentTombstones) {
    const key = String(t.workspace || '') + ':' + String(t.port || '');
    if (seen.has(key)) continue;
    out.push({ workspace: t.workspace, alias: t.alias, cwd: '', port: t.port, ipPort, injectUrl: t.injectUrl, beat: t.lastSeen, offline: true });
  }
  return out;
}

function pickTarget(raw, extraSessions = []) {
  const sessions = mergeTombstones([...liveSessions(), ...extraSessions]);
  const deliverable = sessions.filter((s) => !s.offline);
  const m = /^@([^\s]+)[\s:：]+([\s\S]+)$/.exec(String(raw || '').trim());
  if (m) {
    // ★ 2026-12-30 修复（用户实测：发给关羽→投到硬盘整理）：重名歧义检测（用户规则「必须指定」）。
    //   旧代码 matchSession 全层 find 首中 → @temp 两个 temp 静默投第一个 ✗
    //   规格层（workspace/别名/短名/端口）多命中 → ambiguous 列候选；单命中直接用；零命中才退 fuzzy
    const word = String(m[1]).toLowerCase();
    const portM = word.match(/^([a-z0-9_\-]+)[.:](\d+)$/);
    const exactHits = [];
    const seenExact = new Set();
    for (const s of sessions) {
      const dedupKey = String(s.workspace || '') + ':' + String(s.port || '');
      if (seenExact.has(dedupKey)) continue;
      seenExact.add(dedupKey);
      const a = String(s.alias || '').toLowerCase();
      const short = a.includes('.') ? a.slice(a.indexOf('.') + 1) : a;
      const w = String(s.workspace || '').toLowerCase();
      const portNumM = String(s.injectUrl || '').match(/:(\d+)(?=\/|$)/);
      // ★ B-9 修复：端口子串匹配误命中（:890 匹中 :8900；workspace 子串 temp→template）→ 改精确匹配
      const hit = portM
        ? ((w === portM[1] || a === portM[1] || (short && short === portM[1])) && !!portNumM && portNumM[1] === portM[2])
        : (w === word || a === word || (short && short === word));
      if (hit) exactHits.push(s);
    }
    if (exactHits.length > 1 || exactHits.some((s) => s.offline)) {
      // ★ F1：活+离线同名也算歧义——绝不静默投给独活者（2026-12-31 用户实测：@temp 错投刘备）
      return { text: m[2].trim(), session: null, missed: null, sessions, addressed: true, ambiguous: exactHits, ambiguousWord: m[1] };
    }
    if (exactHits.length === 1) {
      return { text: m[2].trim(), session: exactHits[0], missed: null, sessions, addressed: true, workspace: exactHits[0].workspace };
    }
    const offHits = tombstoneMatches(m[1]);
    if (offHits.length) {
      return { text: m[2].trim(), session: null, missed: m[1], sessions, addressed: true, offlineWord: m[1], offlineHits: offHits };
    }
    // 顺序：别名精确 > 去掉 workspace 前缀 > workspace+名字 > 工作区包含 > cwd 包含
    // （改名支持 `@skills.pdf` 和 `@pdf` 两种写法 —— 同目录多会话切片时必须能精确点名 ✓）
    const hit = matchSession(deliverable, m[1]);
    return { text: m[2].trim(), session: hit || null, missed: hit ? null : m[1], sessions, addressed: true, workspace: hit ? hit.workspace : null };
  }
  const t = String(raw || '').trim();
  // ★ P1-1b 免 @ 对号入座：首词与已注册别名做**单向多字前缀匹配**（用户不想打 @ 弹窗，语音场景尤其）
  //   用户原话：“桥就是匹配前面的几个 char”+“少字肯定不行”
  //   规则：输入必须以别名开头（输入⊇别名，多字或等长），不能别名⊃输入（少字误触）
  //   例：发「小明 帮我看看日志」→ 首词「小明」=别名短名“小明” → 命中；发「小 测试」→ “小”不是“小明”开头 → 不命中
  //   ★ 2026-12-25 修：别名后常跟分隔标点（中文逗号，/顿号、/英文逗号,/冒号/句号。）——用户发「小明，<命令>」
  //   若逗号不剥 → 正文变「，<命令>」→ 会话里「小明，<命令>」难看 ✗。分隔符集加入 ，、,;；。
  const firstWord = t.split(/[\s:：，、,;；。]/)[0];
  if (firstWord && !t.startsWith('/')) {
    const fw = firstWord.toLowerCase();
    // ★ 2026-12-25 修：别名可与正文连写（"小明测试下"）→ 只能剥别名前缀长度，
    //   原 bug: t.slice(firstWord.length) 把整个首词吃掉 → route.text="" → 空消息丢失 ✗
    //   （@AIgateway xxx 有空格走 @ 分支所以总是通 → 就是"加个映射就挂"的现象）
    const prefixLen = (s) => {
      const a = String(s.alias || '').toLowerCase();
      const w = String(s.workspace || '').toLowerCase();
      const shortName = a.includes('.') ? a.slice(a.indexOf('.') + 1) : a;
      // 单向多字前缀：fw 必须以 shortName/w 开头（输入⊇别名），且至少等长（防少字误触）
      const multiPrefix = (input, alias) => alias && input.length >= alias.length && input.startsWith(alias);
      if (multiPrefix(fw, shortName)) return shortName.length;
      if (multiPrefix(fw, w)) return w.length;
      return 0;
    };
    // ★ 2026-12-30 修复：前缀命中也要查重名——多命中(去重后)→ambiguous 列候选，不静默投第一个
    const prefHits = [];
    for (const s of sessions) { const l = prefixLen(s); if (l) prefHits.push({ s, l }); }
    const uniqPref = [];
    const seenPref = new Set();
    for (const h of prefHits) {
      const k = String(h.s.workspace || '') + ':' + String(h.s.port || '');
      if (!seenPref.has(k)) { seenPref.add(k); uniqPref.push(h); }
    }
    if (uniqPref.length === 1) {
      const { s: aliasHit, l: hitLen } = uniqPref[0];
      if (aliasHit.offline) {
        return { text: t, session: null, missed: firstWord, sessions, addressed: true, offlineWord: firstWord, offlineHits: [aliasHit] };
      }
      const rest = t.slice(hitLen).replace(/^[\s:：，、,;；。]+/, '');
      return { text: rest, session: aliasHit, missed: null, sessions, addressed: true, noAt: true, workspace: aliasHit.workspace };
    }
    if (uniqPref.length > 1) {
      return { text: t, session: null, missed: null, sessions, addressed: true, ambiguous: uniqPref.map((h) => h.s), ambiguousWord: firstWord };
    }
  }
  // ★ 2026-12-30 /name 寻址修复：用户打 /temp 想找 temp，但首字符 / 导致跳过一切匹配
  //   → 静默落 sessions[0]（恰好是 dtsX）✗。现在：/word 做精确匹配（workspace/全别名/别名短名），
  //   单命中照 @word 路由；多命中打 ambiguous 标记（handler 列候选要精确指定）；已知命令不受影响。
  const sm = /^\/([^\s]+)(?:[\s:：]+([\s\S]*))?$/.exec(t);
  if (sm) {
    const word = sm[1].toLowerCase();
    const KNOWN = new Set(['ping', 'who', 'sessions', 'aliases', 'setalias', 'status', 'help', 'feishu-sync', 'switch', 'resume']);
    if (!KNOWN.has(word)) {
      const hits = sessions.filter((s) => {
        const w = String(s.workspace || '').toLowerCase();
        const a = String(s.alias || '').toLowerCase();
        const short = a.includes('.') ? a.slice(a.indexOf('.') + 1) : a;
        return w === word || a === word || (short && short === word);
      });
      if (hits.length === 1 && !hits[0].offline) {
        return { text: (sm[2] || '').trim(), session: hits[0], missed: null, sessions, addressed: true, slashAddr: true };
      }
      if (hits.length > 1) {
        return { text: (sm[2] || '').trim(), session: null, missed: null, sessions, addressed: true, ambiguous: hits, ambiguousWord: sm[1] };
      }
      if (hits.length === 1 && hits[0].offline) {
        return { text: (sm[2] || '').trim(), session: null, missed: sm[1], sessions, addressed: true, offlineWord: sm[1], offlineHits: hits };
      }
      if (hits.length === 0) {
        // ★ F3：未知斜杠不再静默投 sessions[0]（心跳最新）
        return { text: (sm[2] || '').trim(), session: null, missed: sm[1], sessions, addressed: true, unknownSlash: true };
      }
      // ★ /temp:8900 端口写法：matchSession 已支持端口精确定位
      if (/^[^:]+:\d+$/.test(word)) {
        const hit = matchSession(sessions, sm[1]);
        if (hit) return { text: (sm[2] || '').trim(), session: hit, missed: null, sessions, addressed: true, slashAddr: true };
      }
    }
  }
  // 斜杠命令（/name、/feishu-sync …）默认投给心跳最新的会话 —— 否则忘了带 @ 会被
  // 「未指定工作区，已忽略」挡掉（用户视角：命令发不进去 ✗）。/ping /status /help /who 已在前面拦走 ✓
  return { text: t, session: sessions[0] || null, sessions, addressed: t.startsWith('/') };
}

/** P1-0b：把 lanAgents（跨机注册）转成 matchSession 能认的 session 形状 */
function lanAgentsToSessions(lanAgents) {
  const out = [];
  // ★ 2026-12-28 key 改 ip:port：workspace 名从 v.workspace 取（路由/显示用纯名）
  for (const [ipPort, v] of lanAgents || []) {
    out.push({
      workspace: v.workspace || ipPort,   // ★ 纯 workspace 名（显示/路由匹配用）
      alias: v.alias || '',
      cwd: '',           // 跨机看不到 cwd，留空
      port: v.injectUrl ? String(v.injectUrl).match(/:(\d+)/)?.[1] : '',
      ipPort,            // ★ 2026-12-30：身份锚——投递必须按它精确定位，禁止裸名重查（重名投错根因）
      injectUrl: v.injectUrl,
      beat: v.at || 0,
      lan: true,         // 标记跨机
    });
  }
  return out;
}

/* ---------------- 发送（卡片优先，纯文本兜底，超长分段） ---------------- */

function makeSender(Lark, client) {
  const send = async (chatId, body) => {
    await client.im.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: chatId, msg_type: body.msg_type, content: body.content },
    });
  };
  const sendText = (chatId, text) =>
    send(chatId, { msg_type: 'text', content: JSON.stringify({ text }) });

  async function sendCard(chatId, title, md) {
    const content = JSON.stringify({
      config: { wide_screen_mode: true },
      header: { template: 'blue', title: { content: title, tag: 'plain_text' } },
      elements: [{ tag: 'markdown', content: md }],
    });
    await send(chatId, { msg_type: 'interactive', content });
  }

  // 分段发送；卡片失败（比如内容触发卡片校验）自动降级纯文本
  return async function reply(chatId, title, text) {
    const chunks = [];
    let rest = String(text || '(空)');
    while (rest.length > CHUNK) {
      let cut = rest.lastIndexOf('\n', CHUNK);
      if (cut < CHUNK * 0.5) cut = CHUNK;
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    chunks.push(rest);
    for (let i = 0; i < chunks.length; i++) {
      const suffix = chunks.length > 1 ? `（${i + 1}/${chunks.length}）` : '';
      const md = chunks[i];
      try { await sendCard(chatId, title + suffix, md); }
      catch (e) { log('卡片发送失败，降级纯文本:', e?.message || e); await sendText(chatId, md); }
    }
  };
}

/* ---------------- pi 执行器 ---------------- */

function runPi(text) {
  const bin = PI_BIN;
  const cwd = process.env.IM_BRIDGE_CWD || SKILLS_ROOT;
  return new Promise((resolve) => {
    const t0 = Date.now();
    const p = spawn(bin, ['-p', text], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); }, TIMEOUT_MS);
    p.stdout.on('data', (d) => { out += d; if (out.length > 400_000) out = out.slice(-400_000); });
    p.stderr.on('data', (d) => { err += d; if (err.length > 20_000) err = err.slice(-20_000); });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, text: `pi 启动失败：${e.message}（PI_BIN=${bin}）` }); });
    p.on('close', (code) => {
      clearTimeout(timer);
      const secs = Math.round((Date.now() - t0) / 1000);
      if (code === null) resolve({ ok: false, text: `pi 超时（>${Math.round(TIMEOUT_MS / 60000)} 分钟），已终止。` });
      else if (code !== 0) resolve({ ok: false, text: `pi 退出码 ${code}（${secs}s）\n${(err || out).slice(-1500)}` });
      else resolve({ ok: true, text: `${out.trim() || '(pi 无输出)'}\n\n_elapsed:${secs}s` });
    });
  });
}


/** 优先把飞书消息**注入到本机正在运行的 pi 会话**（扩展 feishu-sync 的 /inject 端点）；
 *  端点不在（没装扩展/没重启）则返回 {ok:false}，调用方退回「另起 pi 进程」。
 *  返回结构带 reply：端点自己处理掉的命令（/name 等）直接把回执文本带回来 → 手机可见 ✓ */
async function injectToSession(text, chatId, preferredPort = null) {
  // ★ B-5 修复：本机注入改用 client 自动生成的 INJECT_TOKEN（同机同源 ~/.pi/feishu-bridge/inject-token）。
  //   旧代码只读 PI_FEISHU_INJECT_TOKEN 环境变量（从未设置）→ 恒空 token → client 恒 401。
  let localInjectToken = process.env.PI_FEISHU_INJECT_TOKEN || '';
  if (!localInjectToken) {
    try { localInjectToken = fs.readFileSync(path.join(os.homedir(), '.pi', 'feishu-bridge', 'inject-token'), 'utf8').trim(); } catch {}
  }
  // 端口来源：按工作区路由选中的端口 → $PI_FEISHU_INJECT_PORT → .pi/feishu-sync.port → 扫 8899..8904
  const candidates = [];
  if (preferredPort) candidates.push(String(preferredPort));
  if (process.env.PI_FEISHU_INJECT_PORT) candidates.push(process.env.PI_FEISHU_INJECT_PORT);
  for (const f of [path.join(SKILLS_ROOT, '.pi', 'feishu-sync.port'), path.join(process.cwd(), '.pi', 'feishu-sync.port')]) {
    try { const v = fs.readFileSync(f, 'utf8').trim(); if (v) candidates.push(v); } catch {}
  }
  for (let p = 8899; p <= 8904; p++) candidates.push(String(p));
  const tried = new Set();
  for (const port of candidates) {
    if (tried.has(port)) continue;
    tried.add(port);
    try {
      // 先探活，避免把消息发进「ctx 已失效的旧实例」
      const h = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (!h?.ok) continue;
      const r = await fetch(`http://127.0.0.1:${port}/inject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, chat_id: chatId, token: localInjectToken }),
        signal: AbortSignal.timeout(5000),
      });
      const body = await r.json().catch(() => ({}));
      if (r.ok && body.ok) { log(`已注入当前 pi 会话（端口 ${port}，不再另起进程）`); return { ok: true, reply: body.reply || '', handled: !!body.handled, queued: !!body.queued, port }; }
      log(`端口 ${port} 注入失败（HTTP ${r.status}${body.error ? `: ${String(body.error).slice(0, 80)}` : ''}），继续找下一个`);
    } catch (e) {
      log(`端口 ${port} 不可用（${e.name === 'TimeoutError' ? '超时' : e.message}）`);
    }
  }
  log('没有可用的注入端点，退回 pi -p 模式');
  return { ok: false };
}

/** ★ 2026-12-28 从 injectUrl 提取 ip:port（路由 key，天然唯一） */
function ipPortOf(injectUrl) {
  const m = String(injectUrl || '').match(/https?:\/\/([^:/]+):(\d+)/);
  return m ? `${m[1]}:${m[2]}` : 'unknown';
}

/** 投递到另一台机器的注入端点（同 injectToSession 的返回结构，好把命令回执带回手机） */
async function lanInject(url, token, text, chatId, timeoutMs = 6000, image = null, sshPublicKey = null) {
  try {
    // ★ 2026-12-30 审计修复 P1：混合加密（共用 hybridEncrypt）+ 图片也进密文
    //   旧 bug1：RSA 直加密整个 payload → 超 190 字节必炸 0308010C
    //   旧 bug2：image_b64 放在密文外 → 图片内容局域网明文可见
    // ★ 2026-12-30 审计 H-5：删除 plainPayload 明文兜底（旧代码无公钥时把 inject token 明文上网）——改 fail-closed
    let payload;
    let encrypted = false;
    if (sshPublicKey) {
      const payloadObj = { text, chat_id: chatId, token: token || '' };
      // ★ 2026-12-28 图片透传：图片也加密（客户端解密后还原为 image_b64/image_mime）
      if (image && image.b64) payloadObj.image = { b64: image.b64, mime: image.mimeType || 'image/jpeg' };
      const enc = hybridEncrypt(sshPublicKey, JSON.stringify(payloadObj));
      payload = { encrypted: enc, chat_id: chatId };
      // ★ Round B Step2：投递带桥签名（A.7+ client 验签后才执行；老 client 忽略 ts/sig 继续用密文内 token）
      const dts = Date.now();
      payload.ts = dts;
      payload.sig = signCanonical(BRIDGE_KEY.privateKey, injectCanonical(dts, enc));
      encrypted = true;
    } else {
      // ★ 2026-12-30 审计 H-5 收紧：无公钥 = 拒绝 push（旧代码明文+inject token → 局域网可嗅探）。
      //   返回失败 → 调用方入 pull 队列（client 主动拉取，队列不携带 token），消息不丢。
      log(`⚠️ 目标无 RSA 公钥，拒绝明文 push（应升级客户端）：${url}`);
      return { ok: false, error: 'target has no RSA public key — plaintext push refused (client upgrade needed)' };
    }
    const post = (p) => fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(p),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let r = await post(payload);
    let body = await r.json().catch(() => ({}));
    // ★ 2026-12-30 安全收紧（用户质疑「回退明文那加密干嘛」）：
    //   decrypt-failed 明文重发 = 主动降级攻击面（篡改密文即可逼桥发明文）→ 删除，fail-closed。
    if (encrypted && (!r.ok || !body.ok) && String(body.error || '').includes('decrypt failed')) {
      log(`⚠️ 目标解密失败（客户端过旧？需升级），拒绝明文降级：${url}`);
    }
    if (!r.ok || !body.ok) return { ok: false, status: r.status, error: body.error };
    return { ok: true, reply: body.reply || '', handled: !!body.handled, queued: !!body.queued };
  } catch (e) {
    // ★ 详细错误（2026-12-25）：fetch failed 只记 message 看不到 cause（ECONNREFUSED/ETIMEDOUT/代理）
    const cause = e?.cause?.code || e?.cause?.message || '';
    return { ok: false, error: (e.name === 'TimeoutError' ? '超时' : e.message) + (cause ? ` (${cause})` : '') };
  }
}

function piVersion() {
  return new Promise((r) => {
    execFile(PI_BIN, ['--version'], { timeout: 8000 }, (e, so) =>
      r(e ? '(取不到版本)' : String(so).trim()));
  });
}

async function statusText() {
  const lines = [`pi: ${await piVersion()}`];
  try {
    const relay = process.env.PI_RELAY_URL || 'http://127.0.0.1:8788';
    const r = await fetch(`${relay}/health`, { signal: AbortSignal.timeout(2500) });
    const h = await r.json();
    const prov = Object.entries(h.providers || {}).map(([k, v]) => `${k}:${v.hasKey ? 'OK' : 'NOKEY'}`).join(' ');
    lines.push(`relay(${relay.replace('http://', '')}): v${h.version} ${prov}`);
  } catch { lines.push('relay: 不可达'); }
  return lines.join('\n');
}

/* ---------------- 模式实现 ---------------- */

async function doLogin(Lark) {
  const cfg = loadConfig();
  const result = await Lark.registerApp({
    onQRCodeReady(info) {
      console.log('=== 请在 10 分钟内完成授权 ===');
      console.log('手机飞书扫码，或电脑浏览器打开：');
      console.log(info.url);
      console.log(`链接 ${info.expireIn}s 后过期。确认页里会预填：机器人能力 + 发消息权限 + 接收消息事件。`);
    },
    addons: {
      scopes: { tenant: ['im:message:send_as_bot', 'im:message'] },
      events: { items: { tenant: ['im.message.receive_v1'] } },
    },
    createOnly: true,
  });
  cfg.appId = result.client_id;
  cfg.appSecret = result.client_secret;
  cfg.allow = cfg.allow || [];
  saveConfig(cfg);
  console.log('App ID:', result.client_id);
  console.log('凭据已写入:', CONFIG);
  console.log('\n⚠️  还差一步（SDK 不能代设）：开发者后台 → 你的应用 → 事件与回调 → 订阅方式 → 选「使用长连接接收事件」，然后发布版本。');
  console.log('然后：bash feishu-bridge.sh --start');
}

async function doRun(Lark) {
  const cfg = loadConfig();
  let codeId = 'unknown';
  try {
    const { createHash } = await import('node:crypto');
    codeId = createHash('sha1').update(fs.readFileSync(path.join(__dirname, 'feishu-bridge.mjs'))).digest('hex').slice(0, 8);
  } catch {}
  // supervisor 无需记录：node 的父进程就是它（现场抓，不依赖 pid 文件）
  log(`bridge 启动 node_pid=${process.pid} supervisor_pid=${process.ppid} supervised=${process.env.IM_BRIDGE_SUPERVISED === '1' ? 'yes' : 'no'} code=${codeId}`);
  if (!cfg.appId || !cfg.appSecret) {
    console.error('缺少凭据，先执行：node feishu-bridge.mjs --login');
    process.exit(1);
  }
  const client = new Lark.Client({
    appId: cfg.appId, appSecret: cfg.appSecret,
    appType: Lark.AppType.SelfBuild, domain: Lark.Domain.Feishu,
  });
  const reply = makeSender(Lark, client);

  // ★ 2026-12-31 图片下载修正：消息图片正确端点 = im/v1/messages/{message_id}/resources/{image_key}?type=image
  //   （旧端点 im/v1/images/{key} 实测 HTTP 400——23:11:56 日志）；下载后存盘 IMAGE_DIR（LAN 共享目录，桥 /images/<name> 供给，pi 自取）
  // ★ 2026-12-31 共享图片目录可配（PI_FEISHU_IMAGE_DIR，Mac 生产=/path/to/feishu-images）；默认落 SECRETS/images
  const IMAGE_DIR = process.env.PI_FEISHU_IMAGE_DIR || path.join(SECRETS, 'images');
  async function downloadImage(messageId, imageKey) {
    if (!imageKey) return null;
    try {
      // 换 tenant_access_token
      const tr = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
        signal: AbortSignal.timeout(8000),
      });
      const tj = await tr.json().catch(() => ({}));
      const token = tj.tenant_access_token;
      if (!token) { log(`图片下载失败：换 token 失败 ${tj.code} ${tj.msg}`); return null; }
      // 下载图片二进制
      const ir = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId || '')}/resources/${encodeURIComponent(imageKey)}?type=image`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!ir.ok) { log(`图片下载失败：HTTP ${ir.status}`); return null; }
      const buf = Buffer.from(await ir.arrayBuffer());
      const mimeType = ir.headers.get('content-type') || 'image/jpeg';
      // ★ 2026-12-31 存盘 LAN 共享图片目录（文件名=净化 imageKey+扩展名；唯一键天然不冲突；重启不丢=可稍后引用）
      let name = '';
      try {
        fs.mkdirSync(IMAGE_DIR, { recursive: true });
        const ext = mimeType.includes('png') ? 'png' : mimeType.includes('gif') ? 'gif' : mimeType.includes('webp') ? 'webp' : mimeType.includes('bmp') ? 'bmp' : 'jpg';
        name = String(imageKey).replace(/[^A-Za-z0-9._-]/g, '_') + '.' + ext;
        fs.writeFileSync(path.join(IMAGE_DIR, name), buf);
      } catch (e) { log(`⚠️ 图片存盘失败（${e.message}）——继续走 b64 路径`); }
      log(`图片下载成功：${imageKey} → ${buf.length} bytes (${mimeType})${name ? ` 存盘=${name}` : ''}`);
      return { b64: buf.toString('base64'), mimeType, size: buf.length, name };
    } catch (e) {
      log(`图片下载异常：${e.message}`);
      return null;
    }
  }

  // ★ 2026-12-28 图片缓存：收到图片 → 下载 → 缓存 → 问用户「发给谁+什么问题」
  //   结构：Map<message_id, {imageKey, b64, mimeType, chatId, openId, createdAt, timer}>
  const pendingImages = new Map();
  const IMAGE_ASK_TIMEOUT_MS = 60000;  // 60 秒没回复就丢弃
  function cacheImage(messageId, imageKey, chatId, openId) {
    downloadImage(messageId, imageKey).then((img) => {
      if (!img) { log(`图片缓存失败：${imageKey} 下载不到`); return; }
      const timer = setTimeout(() => {
        pendingImages.delete(messageId);
        log(`图片询问超时（60s）丢弃：${imageKey}`);
      }, IMAGE_ASK_TIMEOUT_MS);
      pendingImages.set(messageId, { imageKey, ...img, chatId, openId, createdAt: Date.now(), timer });
      log(`图片已缓存待配对：${imageKey} (${img.size}B) chat=${chatId}`);
    }).catch((e) => log(`图片缓存异常：${e.message}`));
  }
  function resolvePendingImage(messageId) {
    const rec = pendingImages.get(messageId);
    if (rec) { clearTimeout(rec.timer); pendingImages.delete(messageId); }
    return rec || null;
  }

  // ===== 局域网唯一桥：先广播问"有没有人"，没有才起 HTTP + 应答 =====
  const lanAgents = new Map();
  // ★ BUG-06/08/09 修复：消息队列加 ACK 机制 + 容量限制 + 磁盘快照
  //   结构：Map<workspace, Array<{id, text, chatId, createdAt, leasedAt, ackedAt}>>
  const lanInbox = new Map();
  const INBOX_MAX = 100;           // ★ B-15 修复：原名 QUEUE_MAX——与顶层 QUEUE_MAX(=3,投递队列)同名遮蔽，语义混乱
  const MESSAGE_TTL_MS = 3600000;  // 消息 TTL 1 小时
  const LEASE_TIMEOUT_MS = 30000;  // 租约超时 30 秒（未 ACK 则重入队）
  const SNAPSHOT_INTERVAL_MS = 30000; // 快照间隔 30 秒
  const SNAPSHOT_FILE = path.join(SECRETS, 'lan-inbox-snapshot.json');
  let msgIdCounter = 0;

  // ★ 2026-12-27 别名持久化：桥侧记录每个 workspace 的别名，pi 重启后能恢复
  //   结构：{ "<workspace>": { "<alias>": { "ts": 123, "pid": 456 } } }
  const ALIAS_STORE = path.join(SECRETS, 'alias-store.json');
  let aliasStore = {};
  try { aliasStore = JSON.parse(fs.readFileSync(ALIAS_STORE, 'utf8')); } catch { aliasStore = {}; }
  function saveAliasStore() {
    try {
      fs.mkdirSync(SECRETS, { recursive: true });
      fs.writeFileSync(ALIAS_STORE, JSON.stringify(aliasStore, null, 2));
    } catch (e) { log(`⚠️ 别名存储写入失败: ${e.message}`); }
  }
  function aliasSave(ws, aliasVal) {
    if (!ws || !aliasVal) return;
    if (!aliasStore[ws]) aliasStore[ws] = {};
    aliasStore[ws][aliasVal] = { ts: Date.now(), pid: process.pid };
    saveAliasStore();
    log(`别名存储：${ws} → ${aliasVal}`);
  }
  function aliasRestore(ws) {
    const rec = aliasStore[ws];
    if (!rec) return null;
    // ★ 2026-12-27 取最新别名，但跳过 .bash/.NUL 兜底名（旧代码垃圾，不是用户真设的）
    const isJunk = (a) => /\.(bash|NUL)$/i.test(String(a));
    let best = null, bestTs = 0;
    for (const [a, v] of Object.entries(rec)) {
      if (isJunk(a)) continue;   // 跳过兜底名
      if ((v.ts || 0) > bestTs) { bestTs = v.ts || 0; best = a; }
    }
    // 如果全是垃圾名，退而求其次取最新的（至少有个名字）
    if (!best) {
      for (const [a, v] of Object.entries(rec)) {
        if ((v.ts || 0) > bestTs) { bestTs = v.ts || 0; best = a; }
      }
    }
    return best;
  }

  // ★ BUG-09 修复：磁盘快照机制 —— 定期保存队列状态，重启时恢复
  let snapshotTimer = null;
  function scheduleSnapshot() {
    if (snapshotTimer) return; // 已有待执行的快照
    snapshotTimer = setTimeout(() => {
      snapshotTimer = null;
      try {
        const snapshot = {};
        for (const [ws, q] of lanInbox.entries()) {
          snapshot[ws] = q.filter(i => !i.ackedAt).map(({ image, ...rest }) => rest); // 只保存未 ACK 的；★ B-4：图片不进快照（b64 巨大+图片落盘=隐私/体积问题）
        }
        fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot, null, 2));
        log(`快照已保存: ${SNAPSHOT_FILE} (${Object.keys(snapshot).length} workspaces)`);
      } catch (e) {
        log(`⚠️ 快照保存失败: ${e.message}`);
      }
    }, SNAPSHOT_INTERVAL_MS);
  }

  // 启动时从快照恢复
  try {
    if (fs.existsSync(SNAPSHOT_FILE)) {
      const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, 'utf8'));
      let restored = 0;
      for (const [ws, q] of Object.entries(snapshot)) {
        if (Array.isArray(q) && q.length > 0) {
          lanInbox.set(ws, q);
          restored += q.length;
          // 更新 msgIdCounter 避免 ID 冲突
          for (const item of q) {
            if (item.id && item.id >= msgIdCounter) msgIdCounter = item.id;
          }
        }
      }
      if (restored > 0) log(`✓ 从快照恢复 ${restored} 条消息 (${Object.keys(snapshot).length} workspaces)`);
      fs.unlinkSync(SNAPSHOT_FILE); // 恢复后删除快照
    }
  } catch (e) {
    log(`⚠️ 快照恢复失败: ${e.message}`);
  }

  // ★ 大小写不敏感查找（2026-12-25）：Map.get 严格大小写敏感，@AIGateway 找不到 key AIgateway → 退信 ✗
  //   用户实测大小写敏感 + 不是完全匹配就退信 → 根因是投递时 Map.get 敏感。改成折叠大小写查找。
  // ★ 2026-12-28 key 改 ip:port：查找兼容 ip:port（精确）和纯 workspace 名（路由用，命中第一个）
  // ★ B-6 修复：裸名查找必须先判唯一——多命中 → 返回候选列表，绝不猜（与 409/歧义寻址同哲学）。
  //   lanAgentsGet 的裸名分支命中第一个 → 同名两 agent 会投错（关羽→硬盘整理事故的同款根因）。
  const lanMatchesByName = (name) => {
    const lc = String(name || '').toLowerCase();
    return [...lanAgents.values()].filter((v) => String(v.workspace || '').toLowerCase() === lc);
  };

  const lanAgentsGet = (key) => {
    const k = String(key || '');
    if (lanAgents.has(k)) return lanAgents.get(k);          // 精确 ip:port
    const lc = k.toLowerCase();
    // 先试 ip:port 大小写不敏感
    for (const [wk, v] of lanAgents) { if (String(wk).toLowerCase() === lc) return v; }
    // 再试纯 workspace 名（路由 @temp → 命中第一个 temp@*）
    for (const [wk, v] of lanAgents) { if (String(v.workspace || '').toLowerCase() === lc) return v; }
    return undefined;
  };
  // ★ 2026-12-30 修复（用户实测：发给关羽→投到硬盘整理）：投递身份必须来自路由命中的 agent 精确定位。
  //   旧代码 lanAgentsGet(tgt.workspace) 裸名重查 → 重名命中 map 第一个 → 消息投错机器 ✗
  const resolveLanAgent = (s) => {
    if (!s) return null;
    if (s.ipPort && lanAgents.has(s.ipPort)) return lanAgents.get(s.ipPort);
    const m = /\/\/([^:/]+):(\d+)/.exec(String(s.injectUrl || ''));
    if (m) { const k = m[1] + ':' + m[2]; if (lanAgents.has(k)) return lanAgents.get(k); }
    // 本机会话（非 lan）：裸名查找只允许唯一命中，多命中=歧义不猜（回退本地注入）
    const lc = String(s.workspace || '').toLowerCase();
    if (!lc) return null;
    const matches = [...lanAgents.values()].filter((v) => String(v.workspace || '').toLowerCase() === lc);
    return matches.length === 1 ? matches[0] : null;
  };
  const forceStart = process.argv.includes('--force');
  const existingBridge = await probeBridge();
  if (existingBridge && !forceStart) {
    log('局域网已有桥：' + existingBridge.name + ' :' + existingBridge.port + '（agents=' + (existingBridge.agents ?? '?') + '）→ 本机不再起');
    process.exit(0);
  }
  const disco = startDiscoveryResponder({ name: os.hostname(), port: HTTP_PORT, agents: () => lanAgents.size, bridgeKeyPub: BRIDGE_KEY.publicKeyPem });
  // 让 /health 带上 UDP 发现状态（别机探不到时，能立刻分清"没起"还是"被防火墙挡"）
  globalThis.__piDiscoveryState = () => (typeof disco.state === 'function' ? disco.state() : null);
  // ★ BUG-C（2026-12-05 实测）：死登记不清 —— 对方进程没了就不会再心跳，但旧记录一直挂着。
  //   这里每 60s 探一次每个 lanAgent 的 /health，连续 3 次失败 → 摘除（inbox 保留，可 pull 兜底）。
  const AGENT_TTL_MS = 15 * 60 * 1000;
  const sweepAgents = async () => {
    for (const [k, t] of [...agentTombstones]) { if (Date.now() - (t.lastSeen || 0) > 2 * 3600 * 1000) agentTombstones.delete(k); }
    for (const [ws, v] of [...lanAgents.entries()]) {
      let ok = false;
      try {
        const url = String(v.injectUrl || '').replace(/\/inject$/, '/health');
        const r = await fetch(url, { signal: AbortSignal.timeout(2500) });
        ok = r.ok;
      } catch { ok = false; }
      if (ok) { v.fail = 0; v.at = Date.now(); continue; }
      v.fail = (v.fail || 0) + 1;
      if (v.fail >= 3 || Date.now() - (v.at || 0) > AGENT_TTL_MS) {
        recordTombstone(ws, v);
        lanAgents.delete(ws);
        log(`摘除失效 agent：${ws}（${v.injectUrl}，连续 ${v.fail} 次探活失败）→ 留墓碑2h（供歧义判定）`);
      }
    }
  };
  setInterval(() => { sweepAgents().catch(() => {}); }, 60_000).unref?.();

  // 会话列表镜像：写进**项目目录**（沙箱可读），这样 agent 不用 curl 也能知道"我叫什么"
  const MIRROR = path.join(SKILLS_ROOT, '.state', 'feishu-sessions.json');
  const mirrorSessions = () => {
    try {
      const list = liveSessions().map((s) => ({
        workspace: s.workspace,
        alias: s.alias || '',
        session: s.session || null,
        port: s.port,
        cwd: s.cwd,
        ageSec: Math.round((Date.now() - (s.beat || 0)) / 1000),
      }));
      fs.mkdirSync(path.dirname(MIRROR), { recursive: true });
      fs.writeFileSync(MIRROR, JSON.stringify({ at: new Date().toISOString(), count: list.length, sessions: list }, null, 2));
    } catch {}
  };
  mirrorSessions();
  const mirrorTimer = setInterval(mirrorSessions, 30_000);
  mirrorTimer.unref?.();

  // ★ P0-3 修复：桥 HTTP 统一鉴权（默认拒绝，不再静默降级）
  //   从 .secrets/bridge-tokens.json 加载 token→workspace 映射
  //   文件不存在=首次启动，自动生成随机 token 并打印
  let bridgeAuthTokens = null;
  const tokensFile = path.join(SECRETS, 'bridge-tokens.json');
  try {
    if (fs.existsSync(tokensFile)) {
      const raw = JSON.parse(fs.readFileSync(tokensFile, 'utf8'));
      // 格式: { "<token>": "<workspace>", ... } 或 ["token1", "token2"]
      if (Array.isArray(raw)) {
        bridgeAuthTokens = raw[0]; // 简单模式：共用第一个 token
      } else if (typeof raw === 'object') {
        bridgeAuthTokens = new Map(Object.entries(raw)); // workspace 模式
      }
      log(`桥鉴权已启用 (${bridgeAuthTokens instanceof Map ? `${bridgeAuthTokens.size} tokens` : 'shared token'})`);
      if (bridgeAuthTokens instanceof Map && bridgeAuthTokens.size > 0) {
        const firstToken = [...bridgeAuthTokens.keys()][0];
        // ★ 2026-12-30 审计 M-5：token 默认不再打印 stdout（终端/日志/截屏泄露面）→ 写入 600 权限文件
        //   需要终端显示：PI_BRIDGE_SHOW_TOKEN=1 或 --show-token。
        //   UDP 发现带 token 是过渡设计（审计 H-1），Round B 将从应答移除改签名绑定。
        try {
          const tokFile = path.join(SECRETS, 'bridge-token.txt');
          fs.writeFileSync(tokFile, firstToken + '\n', { mode: 0o600 });
          log(`桥鉴权 token 已写入 ${tokFile}（权限 600；终端显示需 PI_BRIDGE_SHOW_TOKEN=1）`);
        } catch (e) { log(`⚠️ token 文件写入失败: ${e.message}`); }
        if (process.env.PI_BRIDGE_SHOW_TOKEN === '1' || process.argv.includes('--show-token')) {
          console.log(`[bridge] 鉴权 token（可访问所有 workspace）: ${firstToken}`);
        }
        // ★ Round B.2 (H-1): 不再 disco.setToken——发现应答不广播 token（局域网明文 token=冒充面）；
        //   legacy Bearer 仍可用（operator 从 bridge-token.txt 读取），但不再主动推给局域网。
      }
    } else {
      // P0-3 修复：首次启动自动生成随机 token
      // 回归 2 修复：token→workspace 方向（key=token, value=workspace）
      const randomToken = crypto.randomBytes(32).toString('hex');
      // '*' = 初始管理员 token，可访问所有 workspace；细粒度隔离请改本文件为 {"<token>": "<workspace>"}
      const tokenData = { [randomToken]: '*' };  // token → workspace
      fs.writeFileSync(tokensFile, JSON.stringify(tokenData, null, 2) + '\n', { mode: 0o600 });
      bridgeAuthTokens = new Map(Object.entries(tokenData));
      // ★ R-3 修复（M-5 补全）：首次启动也不打印 token 到 stdout → 同样写 600 文件；显示需 PI_BRIDGE_SHOW_TOKEN=1
      try {
        fs.writeFileSync(path.join(SECRETS, 'bridge-token.txt'), randomToken + '\n', { mode: 0o600 });
      } catch (e) { log(`⚠️ token 文件写入失败: ${e.message}`); }
      console.log('');
      console.log('╔═══════════════════════════════════════════════════════════════╗');
      console.log('║  首次启动：已生成随机桥鉴权 token                              ║');
      if (process.env.PI_BRIDGE_SHOW_TOKEN === '1' || process.argv.includes('--show-token')) {
        console.log(`║  Token: ${randomToken}  ║`);
      } else {
        console.log('║  Token 已写入 .secrets/bridge-token.txt（权限 600）          ║');
        console.log('║  终端显示：PI_BRIDGE_SHOW_TOKEN=1 或 --show-token           ║');
      }
      console.log('║  已保存到 .secrets/bridge-tokens.json (权限 600)              ║');
      console.log('║  客户端需设置: PI_BRIDGE_TOKEN=<上述token>                    ║');
      console.log('║  该 token 可访问所有 workspace；如需按 workspace 隔离，        ║');
      console.log('║  请编辑 bridge-tokens.json 为 {"<token>": "<workspace>"}       ║');
      console.log('╚═══════════════════════════════════════════════════════════════╝');
      console.log('');
    }
  } catch (e) {
    // P0-3 修复：解析失败直接退出，不降级
    console.error(`❌ 加载 bridge-tokens.json 失败: ${e.message}`);
    console.error('   请删除该文件后重启，或修复 JSON 格式');
    process.exit(1);
  }

  startHttp({
    authTokens: bridgeAuthTokens,
    // ★ 2026-12-30 审计修复 P0：注入 lanAgents（/pi-to-pi 路由需要）
    //   旧代码 bridge-lan.mjs 引用未定义的 lanAgents → ReferenceError → 请求挂死
    lanAgents,
    // ★ Round B Step1/2：桥身份密钥（/pi-to-pi 投递签名 + 验签；register/发现应答公布公钥）
    // ★ 2026-12-31: /pi-to-pi 推送失败回退——按目标 ipPort 入队拉取队列（对端长轮询取走；ipPort 级键=端点隔离，同名不误拉）
    lanInboxPush: (ipPort, it) => {
      const arr = lanInbox.get(ipPort) || [];
      if (arr.length >= INBOX_MAX) throw new Error('queue full');
      const id = ++msgIdCounter;
      arr.push({ id, text: String(it.text || ''), chatId: it.chatId || undefined, createdAt: Date.now(), leasedAt: null, ackedAt: null });
      lanInbox.set(ipPort, arr);
      log(`入队 pi-to-pi 消息 ${id} → key=${ipPort} (queued=${arr.length})`);
      scheduleSnapshot();
      return id;
    },
    imageDir: IMAGE_DIR,
    bridgeKey: BRIDGE_KEY,
    handlers: {
      // ★ Round B.2 (H-2): ipPort → 端点绑定公钥（注册签名门用绑定公钥验签，防注入劫持）
      lookupEntryKey: (ipPort) => {
        const e = lanAgents.get(ipPort);
        return e && e.sshPublicKey ? e.sshPublicKey : null;
      },
      // ★ 2026-12-28 多用户配置页（web-config）：GET / 返回 HTML，/api/* 走 JSON
      onConfig: createConfigHandler(),
      stats: () => ({
        agents: lanAgents.size,
        inbox: [...lanInbox.values()].reduce((a, b) => a + b.length, 0),
        discovery: (globalThis.__piDiscoveryState?.() || null),
      }),
      listAgents: () =>
        [...lanAgents.entries()].map(([w, v]) => ({ workspace: v.workspace || w, ipPort: w, injectUrl: v.injectUrl, alias: v.alias || '', caps: v.caps || [], at: v.at, fail: v.fail || 0 })),
      // 会话名（给 /sessions 和 .state 镜像用）：workspace / alias / session / port / cwd / 心跳年龄
      listSessions: () =>
        liveSessions().map((s) => ({
          workspace: s.workspace,
          alias: s.alias || '',
          session: s.session || null,
          port: s.port,
          pid: s.pid,
          cwd: s.cwd,
          ageSec: Math.round((Date.now() - (s.beat || 0)) / 1000),
        })),
      onWho: () => fmtAll([...lanAgents.entries()]),   // GET /who：不用手机也能看回执内容（排障用）
      onRegister: async (b) => {
        // caps：客户端能力位（例 ["webai","cdp","pdf"]）→ 派活时看得见"哪台能开浏览器"✓
        // ★ alias 必须存（P1-0a）：client 注册时传了 alias，之前被丢弃 → 跨机 @别名 路由坏 ✗
        const ws = String(b.workspace);
        // ★ 2026-12-28 路由 key 改 ip:port（修同名 workspace 互相覆盖 bug）
        //   一个 workspace 一个独立 ip:port → ip:port 天然唯一，不覆盖
        //   显示名还是 workspace 名（人类用）；机器路由用 ip:port
        const injectUrl = String(b.injectUrl);
        
        // ★ 2026-12-30 审计 H-4/M-7 收紧：字符串黑名单 → 解析为 IP 后校验私网段
        //   旧代码只查 169.254.*/metadata 字符串、不解析 DNS → 公网 VPS/内网其他主机/DNS rebinding 全放行 ✗
        //   现在：hostname 必须解析为私网（10/8、172.16/12、192.168/16）或回环；解析不了 → 拒绝
        //   残余：fetch 仍用原 hostname（rebinding 到私网的理论窗口），Round B 改「按已解析 IP fetch」
        const isPrivateIp = (ip) =>
          ip === '127.0.0.1' || ip === '::1' || ip === 'localhost' ||   // ★ R-1 修复：localhost 跳过 DNS → 直接按回环放行
          /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2[0-9]|3[01])\./.test(ip) ||
          /^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip);  // ★ R-1：IPv6 ULA/链路本地也属私网
        try {
          const url = new URL(injectUrl);
          // ★ N-3 修复（RoundB前复核）：IPv6 字面量主机名带方括号（[fd00:ec2::254]）→ 不匹 IPv4 正则/localhost，
          //   dns.lookup 必失败，IPv6 ULA/链路本地正则与 fd00 单拦对字面量全成死代码。去括号让字面量走同一校验路径（失败方向不变：解析不了=拒）
          const hostname = url.hostname.replace(/^\[|\]$/g, '');
          // 拒绝链路本地和元数据地址（但放行 127.0.0.1 本机模式）
          if (hostname.startsWith('169.254.') || hostname.includes('metadata')) {
            log(`⚠️ 拒绝注册：injectUrl 指向受限地址 ${hostname}`);
            return { ok: false, error: 'injectUrl 指向受限地址（链路本地/元数据）' };
          }
          let ip = hostname;
          if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) && hostname !== 'localhost') {
            try {
              // ★ R-1 修复：DNS 加 3s 超时——不可达 DNS 不得把 /register 请求挂死
              ip = await Promise.race([
                dns.promises.lookup(hostname).then((r) => r.address),
                new Promise((_, rej) => setTimeout(() => rej(new Error('DNS 解析超时(3s)')), 3000)),
              ]);
            }
            catch (e) {
              log(`⚠️ 拒绝注册：injectUrl 主机名无法解析 ${hostname}（${e.message}）`);
              return { ok: false, error: 'injectUrl 主机名无法解析' };
            }
          }
          if (ip === 'fd00:ec2::254') {   // ★ R-1：AWS IPv6 元数据地址（落在 ULA 段内，单独拦）
            log(`⚠️ 拒绝注册：injectUrl 指向元数据地址 ${ip}`);
            return { ok: false, error: 'injectUrl 指向受限地址（元数据）' };
          }
          if (!isPrivateIp(ip)) {
            log(`⚠️ 拒绝注册：injectUrl 解析为非私网地址 ${ip}（hostname=${hostname}）`);
            return { ok: false, error: 'injectUrl 必须为私网局域网地址或回环' };
          }
          // 端口白名单（8899-8999）- 可通过环境变量覆盖
          const port = parseInt(url.port, 10);
          const portMin = parseInt(process.env.FEISHU_INJECT_PORT_MIN || '8899', 10);
          const portMax = parseInt(process.env.FEISHU_INJECT_PORT_MAX || '8999', 10);
          if (isNaN(port) || port < portMin || port > portMax) {
            log(`⚠️ 拒绝注册：injectUrl 端口 ${port} 不在白名单（${portMin}-${portMax}）`);
            return { ok: false, error: `injectUrl 端口不在白名单（${portMin}-${portMax}）` };
          }
        } catch (e) {
          log(`⚠️ 拒绝注册：injectUrl 格式无效 ${injectUrl}`);
          return { ok: false, error: 'injectUrl 格式无效' };
        }
        
        const ipPort = ipPortOf(injectUrl);
        // ★ BUG-07 修复：session_id 用于多会话路由
        const sessionId = String(b.session_id || b.session || ''); // 兼容旧字段名
        const newAlias = String(b.alias || '');
        // ★ 2026-12-30 修复：存储客户端公钥，用于加密注入命令
        // ★ 审计修复：公钥必须是可解析的 RSA（旧客户端可能报 Ed25519/坏键 → 后续加密必炸 unsupported）
        //   无效公钥 → 不存（该目标拒绝 push 投递，fail-closed，见 lanInject），并告警
        let sshPublicKey = '';
        const rawKey = String(b.ssh_public_key || '');
        if (rawKey) {
          try {
            const ko = crypto.createPublicKey(rawKey);
            if (ko.asymmetricKeyType !== 'rsa') {
              log(`⚠️ 拒绝无效公钥（${ko.asymmetricKeyType}，需 RSA）：workspace=${ws}`);
            } else if ((ko.asymmetricKeyDetails?.modulusLength || 0) !== 2048) {
              // ★ B-10 补（RoundB前复核）：不只拒 <2048——>2048 也拒：client 解密硬切 256B encKey 块（blob.subarray(0,256)），
              //   4096 位注册放行但解密必 oaep decoding error（复核方实测）→ 协议只支持 2048，注册即拒非 2048
              log(`⚠️ 拒绝公钥（${ko.asymmetricKeyDetails?.modulusLength}-bit ≠ 2048，client 解密硬切 256B 块）：workspace=${ws}`);
            } else sshPublicKey = rawKey;
          } catch (e) {
            log(`⚠️ 拒绝无效公钥（解析失败：${e.message}）：workspace=${ws}`);
          }
        }
        // ★ 全局别名冲突检测（2026-12-25）：同别名被多个 workspace 占用 → 警告 + 回冲突信息给 client（不拒注册，但路由会不确定）
        let aliasConflict = null;
        if (newAlias) {
          const conflicts = [];
          const newAliasLc = newAlias.toLowerCase();
          for (const [otherKey, v] of lanAgents) {
            // 冲突检测大小写不敏感（与别名匹配一致：小明 vs 小明 大小写混用也要判冲突）
            if (otherKey !== ipPort && String(v.alias || '').toLowerCase() === newAliasLc) conflicts.push(v.workspace || otherKey);
          }
          if (conflicts.length) {
            aliasConflict = { alias: newAlias, takenBy: conflicts };
            log(`⚠️ 别名冲突：「${newAlias}」已被 ${conflicts.join(',')} 占用，${ws} 也要用 → 路由会落到心跳最新的那个`);
          }
        }
        // ★ 2026-12-28 同名 workspace 检测（不同 ip:port 但 workspace 名相同）→ 提示设别名
        let nameConflict = null;
        const sameName = [];
        for (const [otherKey, v] of lanAgents) {
          if (otherKey !== ipPort && String(v.workspace || '') === ws) sameName.push(otherKey);
        }
        if (sameName.length) {
          nameConflict = { workspace: ws, others: sameName };
          log(`⚠️ 工作区重名：同时在两台机器发现重名「${ws}」工作区（${sameName.join(' / ')} / ${ipPort}），为避免冲突请注意区分，建议设置好别名（/feishu-sync alias）`);
        }
        // ★ 2026-12-31 端口占用防线（错投根因之一，09:31 实测）：同 ipPort 键下已有不同 workspace → 拒绝注册。
        //   污染模式：peer reload-self 后旧端口未释放 → client 换端口重注册 → 顶掉同键他人条目 →
        //   名字解析指向错误 URL → 消息错投窗口（受害者心跳重注册后自愈，窗口期几十秒——正是『偶发错投』的形态）。
        //   同 workspace 自覆盖（重注册/端口不变）放行；异 workspace 抢活端口 = 冲突 → fail-closed 拒绝。
        const occ = lanAgents.get(ipPort);
        if (occ && String(occ.workspace || '') !== ws) {
          const occAge = Date.now() - Number(occ.at || 0);
          if (occAge < AGENT_TTL_MS) {
            log(`⚠️ 拒绝注册（端口占用）：${ipPort} 已被「${occ.workspace}」占用（${Math.round(occAge/1000)}s 前活跃），「${ws}」抢注 → 拒绝（防条目污染错投）`);
            return { ok: false, error: `port ${ipPort} already bound to workspace '${occ.workspace}' — refusing takeover by '${ws}' (client must register its own port)` };
          }
          log(`ℹ️ 端口接管：${ipPort} 原 occupant「${occ.workspace}」已过期（${Math.round(occAge/60000)} 分钟前）→ 「${ws}」接管`);
        }
        lanAgents.set(ipPort, {
          workspace: ws,   // ★ 显示名/路由匹配用纯 workspace 名
          injectUrl,
          token: b.token || '',
          alias: newAlias,
          session: sessionId, // ★ BUG-07 修复：存储 session_id
          caps: Array.isArray(b.caps) ? b.caps.slice(0, 8) : [],
          at: Date.now(),
          fail: 0,
          // ★ 2026-12-30 修复：存储客户端公钥，用于加密注入命令
          sshPublicKey,
        });
        // ★ 2026-12-27 别名持久化：注册时把别名存到桥（pi 重启后能恢复）
        if (newAlias) aliasSave(ws, newAlias);
        log('注册 agent：' + ws + ' @' + ipPort + (newAlias ? '（别名 ' + newAlias + '）' : '') + (sessionId ? ' (session=' + sessionId + ')' : '') + ' -> ' + injectUrl);
        return { workspace: ws, agents: lanAgents.size, aliasConflict, nameConflict };
      },
      onPull: async (ws, wait, srcIp, clientPort, pullSignal) => {
        // ★ BUG-06 修复：lease 机制 —— 取走消息后标记为"已租"，等待 ACK
        // ★ BUG-07 修复：按 session_id 路由（如果提供）
        // ★ 2026-12-28 pull 队列按来源 IP 隔离：srcIp + ws → 映射到 ip:port 查队列
        //   一个 workspace 一个独立 ip:port → 来源 IP 能唯一定位是哪台机器在 pull
        const now = Date.now();
        // 映射：从 lanAgents 找 workspace===ws 且 injectUrl host===srcIp 的条目 → ip:port
        let inboxKey = ws; // 默认回退纯 ws（兼容旧行为/找不到时）
        // ★ B-8 修复：client 带自身端口 → 直接 ip:port 精确定位（同名同机歧义彻底解决）；旧 client 不带 → 走 srcIp 映射
        if (clientPort && srcIp && lanAgents.has(`${srcIp}:${clientPort}`)) inboxKey = `${srcIp}:${clientPort}`;
        if (inboxKey === ws && srcIp) {
          for (const [ipPort, v] of lanAgents) {
            if (String(v.workspace || '') === ws) {
              const m = String(v.injectUrl || '').match(/https?:\/\/([^:/]+):/);
              if (m && m[1] === srcIp) { inboxKey = ipPort; break; }
            }
          }
        }
        const pick = (item) => {
          // 标记为已租
          item.leasedAt = now;
          // ★ 2026-12-30 审计 M-3：lease_token 全串存到 item——ACK 时全串精确比对（旧代码只取 id → 任何人可 ACK 他人消息）
          item.leaseToken = `lease_${item.id}_${now}`;
          return {
            id: item.id,
            text: item.text || '',
            workspace: ws,
            session_id: item.sessionId || '', // ★ BUG-07：返回目标 session_id
            chat_id: item.chatId || undefined,
            image: item.image ? { b64: item.image.b64, mime: item.image.mimeType } : undefined, // ★ B-4：图片随 pull 下发
            lease_token: item.leaseToken, // 用于 ACK 验证
          };
        };

        // 清理过期消息
        const cleanup = () => {
          const q = lanInbox.get(inboxKey) || [];
          const alive = q.filter(item => {
            // 已 ACK 的删除
            if (item.ackedAt) return false;
            // TTL 过期的删除
            if (now - item.createdAt > MESSAGE_TTL_MS) return false;
            // 租约超时但未 ACK 的 → 重置 leasedAt，允许重新投递
            if (item.leasedAt && now - item.leasedAt > LEASE_TIMEOUT_MS) {
              item.leasedAt = null;
              log(`⚠️ 消息 ${item.id} 租约超时，重入队`);
            }
            return true;
          });
          lanInbox.set(inboxKey, alive);
        };

        cleanup();
        const q = lanInbox.get(inboxKey) || [];
        // ★ B-8 修复：旧比较 sessionId===ws 恒假（sessionId 是会话 UUID、ws 是工作区名）→ 死代码。
        //   改比「当前注册会话」（该 agent 注册时的 session）；匹配不到 → 退回任意未租（向后兼容）。
        const curSess = String(lanAgents.get(inboxKey)?.session || '');
        const item = (curSess ? q.find(i => i.sessionId && i.sessionId === curSess) : null) || q.find(i => !i.leasedAt);
        if (item) return pick(item);

        if (wait > 0) {
          const t0 = Date.now();
          while (Date.now() - t0 < wait * 1000) {
            if (pullSignal?.aborted) return { text: null, workspace: ws }; // ★ B-16(c)-2：client 断连 → 提前退出，不空转满 wait
            await new Promise((r) => setTimeout(r, 500));
            cleanup();
            const qq = lanInbox.get(inboxKey) || [];
            const it = (curSess ? qq.find(i => i.sessionId && i.sessionId === curSess) : null) || qq.find(i => !i.leasedAt);
            if (it) return pick(it);
          }
        }
        return { text: null, workspace: ws };
      },

      // ★ BUG-06 修复：ACK 接口 —— client 确认收到后删除消息
      onAck: async (leaseToken) => {
        if (!leaseToken) return { ok: false, error: 'missing lease_token' };
        // ★ 2026-12-30 审计 M-3：全串精确匹配（id+毫秒时间戳）——旧代码只取 id 遍历，
        //   知道 lease_<id>_<任意> 格式即可 ACK 他人消息 → 消息静默丢失。全串匹配 = 证明你持有发给你那次租约。
        const lt = String(leaseToken);
        for (const [ws, q] of lanInbox.entries()) {
          const idx = q.findIndex(i => i.leaseToken && i.leaseToken === lt);
          if (idx >= 0) {
            q[idx].ackedAt = Date.now();
            log(`✓ 消息 ${q[idx].id} 已 ACK (workspace=${ws})`);
            // 触发快照
            scheduleSnapshot();
            return { ok: true, workspace: ws };
          }
        }
        return { ok: false, error: 'message not found or lease mismatch' };
      },
      // ★ 2026-12-27 别名持久化：client 存/取别名
      onAliasSave: async (ws, aliasVal) => {
        if (!ws || !aliasVal) return { ok: false, error: 'need workspace + alias' };
        aliasSave(ws, aliasVal);
        return { ok: true, workspace: ws, alias: aliasVal };
      },
      onAliasRestore: async (ws) => {
        if (!ws) return { ok: false, error: 'need workspace' };
        const a = aliasRestore(ws);
        return { ok: true, workspace: ws, alias: a || null };
      },
      onSend: async (text, b) => {
        if (!text) return { ok: false, error: 'empty text' };
        // ★ 2026-12-30 审计低-4：支持调用方指定 chat_id（旧代码恒用 defaultChatId → `!` 命令回执错投/发不出）
        const chat = (b && b.chat_id) || cfg.defaultChatId || '';
        await reply(chat, '来自 agent', String(text).slice(0, 3000));
        return { ok: true };
      },
      onInject: async (b) => {
        const ws = String(b.workspace || 'default');
        // ★ B-6/B-8 修复：旧代码按裸 ws key 入队——但 client 按 ip:port key 拉 → /inject 入队的消息永远拉不到（静默丢失）。
        //   现在：裸名必须唯一命中已注册 agent → 按其 ip:port 入队；同名多个 → 拒绝并返回候选（绝不猜）。
        const injCands = lanMatchesByName(ws);
        if (injCands.length > 1) {
          return { ok: false, error: `target '${ws}' ambiguous: ${injCands.map((v) => ipPortOf(v.injectUrl)).join(', ')} — use workspace:port`, candidates: injCands.map((v) => ipPortOf(v.injectUrl)) };
        }
        const wsKey = injCands[0] ? ipPortOf(injCands[0].injectUrl) : ws;
        const arr = lanInbox.get(wsKey) || [];
        
        // ★ BUG-08 修复：队列容量限制（★ B-15：INBOX_MAX——原名 QUEUE_MAX 与顶层投递队列(=3)同名遮蔽，语义混乱）
        if (arr.length >= INBOX_MAX) {
          log(`⚠️ 队列已满 (${INBOX_MAX})，拒绝消息 key=${wsKey}`);
          return { ok: false, error: 'queue full', workspace: ws };
        }
        
        const msgId = ++msgIdCounter;
        arr.push({
          id: msgId,
          text: String(b.text || ''),
          chatId: b.chatId || undefined,
          createdAt: Date.now(),
          leasedAt: null,
          ackedAt: null,
        });
        lanInbox.set(wsKey, arr);
        log(`入队消息 ${msgId} → key=${wsKey} (queued=${arr.length})`);
        scheduleSnapshot();
        return { ok: true, queued: arr.length, workspace: ws, id: msgId };
      },
    },
  });
  log('LAN 桥已就绪 http://0.0.0.0:' + HTTP_PORT + '（UDP 发现 ' + DISCOVERY_PORT + '）');
  // ===== 局域网层结束 =====


  // 串行队列
  const queue = [];
  let busy = false;
  const pump = async () => {
    if (busy) return;
    const job = queue.shift();
    if (!job) return;
    busy = true;
    try { await job(); } catch (e) { log('任务异常:', e?.message || e); }
    busy = false;
    setImmediate(pump);
  };

  const dispatcher = new Lark.EventDispatcher({}).register({
    'im.message.receive_v1': async (data) => {
      try {
        const msg = data.message || {};
        const openId = data.sender?.sender_id?.open_id || '(unknown)';
        const chatId = msg.chat_id;
        const chatType = msg.chat_type || '?';
        const messageId = msg.message_id || '';
        const parentId = msg.parent_id || '';  // ★ 引用回复：被回复的消息 id
        // 结构化日志：agent 可从 .secrets/im-bridge.log 监控并读出 open_id
        log(`EVENT msg chat_type=${chatType} chat=${chatId} sender_open_id=${openId} msg_id=${messageId} parent=${parentId || '-'}`);
        // ★ 修复：不再硬拒绝非文本消息，透传给 pi 处理
        //   支持 text / image / file / audio / media / sticker / interactive
        const contentObj = JSON.parse(msg.content || '{}');
        let text = '';
        let imagePayload = null;  // ★ 图片配对后携带 {b64, mimeType}

        if (msg.message_type === 'text') {
          text = (contentObj.text || '').trim();
          // ★ 2026-12-28 引用回复配对：这条文字引用了某张图片 → 合并发送
          if (parentId && pendingImages.has(parentId)) {
            const img = resolvePendingImage(parentId);
            if (img) {
              imagePayload = { b64: img.b64, mimeType: img.mimeType, name: img.name || '' };
              log(`引用回复配对成功：parent=${parentId} → 图片 ${img.imageKey} + 文字「${text.slice(0,40)}」`);
            }
          }
        } else if (msg.message_type === 'image') {
          // ★ 2026-12-28 图片消息：下载 + 缓存 + 问用户「发给谁+什么问题」
          const imageKey = contentObj.image_key || '';
          if (imageKey) {
            cacheImage(messageId, imageKey, chatId, openId);
            // 回询问卡片（60 秒内引用回复或直接发文字都能配对）
            reply(chatId, '📷 收到图片',
              `已收到图片（${imageKey.slice(0,16)}…）。\n\n` +
              `请回复格式：**@会话名 你的问题**\n` +
              `例：@小明 这张图是什么？\n\n` +
              `（60 秒内有效；或长按此消息→引用回复，自动配对）`);
            return;  // 图片不直接发 pi，等用户回复配对
          }
          text = `[图片消息: 无 image_key]`;
        } else if (msg.message_type === 'file') {
          // 文件消息：提取 file_name
          const fileName = contentObj.file_name || 'unknown';
          text = `[文件消息: ${fileName}]`;
          log(`收到文件消息 (${fileName})，转发给 pi`);
        } else if (msg.message_type === 'audio') {
          text = '[语音消息]';
          log('收到语音消息，转发给 pi');
        } else if (msg.message_type === 'media') {
          text = '[视频消息]';
          log('收到视频消息，转发给 pi');
        } else if (msg.message_type === 'sticker') {
          text = '[表情贴纸]';
          log('收到表情贴纸，转发给 pi');
        } else if (msg.message_type === 'interactive') {
          // 卡片消息：提取文本内容
          const cardContent = contentObj.card || {};
          text = `[卡片消息: ${JSON.stringify(cardContent).slice(0, 200)}]`;
          log('收到卡片消息，转发给 pi');
        } else {
          // 其他类型：记录并转发
          text = `[${msg.message_type} 消息]`;
          log(`收到 ${msg.message_type} 消息，转发给 pi`);
        }
        
        // 剥飞书 mention 占位符
        text = text.replace(/^@_user_\d+\s*/, '').trim();
        if (!text && !imagePayload) return;

        // ★ 2026-12-28 状态机配对：用户没引用、但刚发过图片询问 → 直接发文字配对最近图片
        //   （引用回复已在上面 parentId 分支处理；这里是兜底：发图后 60s 内直接发文字）
        if (!imagePayload && text) {
          // 找该 chat 最近的待配对图片（60s 内）
          let recentImg = null, recentTs = 0;
          for (const [mid, rec] of pendingImages) {
            if (rec.chatId === chatId && rec.createdAt > recentTs) { recentTs = rec.createdAt; recentImg = { mid, ...rec }; }
          }
          if (recentImg && Date.now() - recentImg.createdAt < IMAGE_ASK_TIMEOUT_MS) {
            imagePayload = { b64: recentImg.b64, mimeType: recentImg.mimeType, name: recentImg.name || '' };
            resolvePendingImage(recentImg.mid);
            log(`状态机配对：chat=${chatId} 最近图片 ${recentImg.imageKey} + 文字「${text.slice(0,40)}」`);
          }
        }

        // 白名单：每条消息重读配置 → 改文件即时生效
        const cur = loadConfig();
        if (!(cur.allow || []).includes(openId)) {
          // ★ 2026-12-30 审计 H-6 收紧：移除自举自动登记与 autoEnroll 自动放行——
          //   旧代码：谁先私聊机器人谁拿权限，且 autoEnroll=true 时任何人自动进白名单=白名单完全失效（可驱动本地 pi 执行）。
          //   现在：未授权一律只回显 open_id、绝不执行、绝不写配置；登记必须手工（兼修审计低-6：不再记录未授权消息内容）。
          log(`UNAUTHORIZED open_id=${openId} — 可在 .secrets/feishu.json 的 allow 里加这一行`);
          await reply(chatId, '未授权', `你的 open_id：\n${openId}\n\n把它加进 .secrets/feishu.json 的 "allow" 数组即可（改完立即生效）。\n出于安全，已不支持自动登记（2026-12-30 审计收紧）。`);
          return;
        }

        // 先算路由（剥掉 @工作区 前缀），命令判定用剥离后的文本 —— 这样 @skills /who 也认
        // ★ P1-0b：合并跨机 lanAgents（带 alias）→ 手机 @别名 能命中跨机会话
        const route = pickTarget(text, lanAgentsToSessions(lanAgents));
        const cmdText = route.text;
        // ★ 2026-12-30 同名斜杠寻址：/temp 命中两个 temp → 不猜目标，列候选要精确指定
        if (route.ambiguous) {
          const ex = (s) => '@' + s.workspace + (s.port ? ':' + s.port : '');
          const list = route.ambiguous.map((s) => `  ${ex(s)}${s.alias ? '（别名 ' + s.alias + '）' : ''}${s.offline ? ` ⛔离线（最后在线 ${Math.max(1, Math.round((Date.now() - (s.beat || 0)) / 60000))} 分钟前）` : ''}`).join('\n');
          const first = route.ambiguous.find((s) => !s.offline) || route.ambiguous[0];
          await reply(chatId, '同名会话', `「${route.ambiguousWord}」匹配到 ${route.ambiguous.length} 个会话：\n${list}\n\n带端口精确指定，如：${ex(first)} 你的问题`);
          return;
        }
        if (cmdText === '/ping') {
          const live = liveSessions();
          await reply(chatId, 'pong', '桥在跑 ✅\n\n活着的 pi 会话：\n' + fmtSessions(live) + '\n\n（用 @工作区名 指定；不带前缀=心跳最新的那个）');
          return;
        }
        if (cmdText === '/who' || cmdText === '/sessions') {
          await reply(chatId, '活着的 pi 会话', fmtAll([...lanAgents.entries()]) + '\n\n用法：@工作区名 你的问题');
          return;
        }
        // ★ /aliases：列全局所有别名 + 冲突检测（2026-12-25）
        if (cmdText === '/aliases') {
          const all = [...liveSessions(), ...lanAgentsToSessions(lanAgents)];
          const byAlias = new Map();
          for (const s of all) {
            const a = String(s.alias || '').replace(/^.*\./, '');  // 取短名（去 workspace. 前缀）
            if (!a || /\.NUL$/i.test(String(s.alias || ''))) continue;
            if (!byAlias.has(a)) byAlias.set(a, []);
            byAlias.get(a).push(s.workspace);
          }
          const lines = [`全局别名（${byAlias.size} 个）：`];
          let hasConflict = false;
          for (const [a, wss] of byAlias) {
            const conflict = wss.length > 1 ? ' ⚠️冲突(' + wss.join(', ') + ') → 路由落心跳最新' : '';
            if (wss.length > 1) hasConflict = true;
            lines.push(`  ${a} → ${wss.join(', ')}${conflict}`);
          }
          if (!byAlias.size) lines.push('  （无已命名会话；用 /feishu-sync alias 小红 设一个）');
          if (hasConflict) lines.push('\n⚠️ 有冲突别名 → 发该别名会落到心跳最新的会话，建议改名区分');
          await reply(chatId, '全局别名', lines.join('\n'));
          return;
        }
        // ★ /setalias <workspace> <new-name>：远程改别名（2026-12-25）
        //   用法：/setalias AIgateway 小明 → 转发 /feishu-sync alias 小明 到目标机器
        //   目标机器改别名后重新注册 → 桥更新路由表 → 手机 @小明 立刻能到
        if (cmdText.startsWith('/setalias')) {
          const parts = cmdText.trim().split(/\s+/);
          if (parts.length < 3) {
            await reply(chatId, '用法错误', '用法：/setalias <workspace> <new-name>\n例：/setalias AIgateway 小明');
            return;
          }
          const [, wsInput, newName] = parts;
          
          // ★ 2026-12-30 修复：解析 workspace:port 格式（如 temp:8093）
          //   原来直接把 temp:8093 当作 workspace 名，导致找不到目标
          //   现在解析出 workspace 和 port，分别处理
          let ws = wsInput;
          let targetPort = null;
          const wsPortMatch = wsInput.match(/^([^:]+):(\d+)$/);
          if (wsPortMatch) {
            ws = wsPortMatch[1];
            targetPort = wsPortMatch[2];
          }
          
          // ★ 2026-12-29 撞名检测：多个同名 workspace 时，要求用户用端口精确指定
          const sameNameAgents = [];
          for (const [ipPort, v] of lanAgents) {
            if (String(v.workspace || '').toLowerCase() === ws.toLowerCase()) {
              sameNameAgents.push({ ipPort, workspace: v.workspace, injectUrl: v.injectUrl });
            }
          }
          
          // ★ 2026-12-30 修复：如果指定了端口，直接找对应端口的 agent
          let tgt = null;
          if (targetPort) {
            // 指定了端口 → 直接找对应端口的 agent
            for (const [ipPort, v] of lanAgents) {
              const port = ipPort.split(':')[1];
              if (port === targetPort && String(v.workspace || '').toLowerCase() === ws.toLowerCase()) {
                tgt = v;
                break;
              }
            }
            if (!tgt) {
              await reply(chatId, '拒绝：目标未上线',
                `找不到 workspace「${ws}」端口 ${targetPort} 的在线 agent。\n` +
                `已注册的局域网 agent：${lanAgents.size ? [...lanAgents.keys()].join(', ') : '(无)'}`);
              return;
            }
          } else {
            // 未指定端口 → 检查是否有多个同名 workspace
            if (sameNameAgents.length > 1) {
              // 多个同名 workspace → 要求用户用端口精确指定
              const list = sameNameAgents.map(a => `  @${a.workspace}:${a.ipPort.split(':')[1]}`).join('\n');
              await reply(chatId, '需要精确指定',
                `发现多个同名工作区「${ws}」，请用端口精确指定：\n${list}\n\n` +
                `例：/setalias ${ws}:8901 ${newName}`);
              return;
            }
            // 先查目标 workspace 是否可达（★ 2026-12-27 用户要求：没上线就拒绝）
            tgt = lanAgentsGet(ws);
          }
          if (!tgt || !tgt.injectUrl) {
            await reply(chatId, '拒绝：目标未上线',
              `workspace「${ws}」没有在线的注入端点，无法设置别名。\n` +
              `已注册的局域网 agent：${lanAgents.size ? [...lanAgents.keys()].join(', ') : '(无)'}\n` +
              `让目标机器上线（pi 里 /reload 或重启），再试 /setalias ${ws} ${newName}`);
            return;
          }
          // 转发 /feishu-sync alias <newName> 到目标机器
          const inj = await lanInject(tgt.injectUrl, tgt.token, `/feishu-sync alias ${newName}`, chatId, 6000, null, tgt.sshPublicKey);
          if (inj.ok) {
            // ★ 2026-12-27 别名持久化：成功设别名后存到桥（pi 重启后能恢复）
            aliasSave(ws, newName);
            if (inj.reply) await reply(chatId, '远程改别名 ✅', inj.reply);
            else await reply(chatId, '已投递', `已转发 /feishu-sync alias ${newName} → @${ws}（局域网）`);
            log(`远程改别名：${ws} → ${newName}（${tgt.injectUrl}）`);
          } else {
            await reply(chatId, '投递失败', `转发到 ${tgt.injectUrl} 失败：${inj.error || inj.status}`);
            log(`远程改别名失败：${ws} → ${tgt.injectUrl}（${inj.error || inj.status}）`);
          }
          return;
        }
        if (cmdText === '/status') { await reply(chatId, 'status', await statusText() + '\n\n活着的 pi 会话：\n' + fmtSessions(liveSessions())); return; }
        if (cmdText === '/help') {
          await reply(chatId, '帮助', [
            '直接发任意文本 → 交给「心跳最新的」pi 会话执行',
            '@工作区名 问题 → 指定某个工作区（如 @skills 你好）—— 不带 @ 的消息会被忽略（省 token）',
            '/who    列出活着的 pi 会话    /ping 活着吗',
            '/setalias <ws> <name>  远程改别名    /aliases  列全局别名',
            '（POST /send 是**发通知到飞书**，不是投递给 agent；投递走 /register + injectUrl）',
            '/status pi/relay 状态         /help 这份说明',
          ].join('\n'));
          return;
        }

        if (queue.length >= QUEUE_MAX) { await reply(chatId, '排队已满', '手头还有任务在跑，稍后再发'); return; }
        const ahead = queue.length;
        // 路由结果已在上面算好（route）
        // ★ BUG-8（2026-12-05 实测）：跨机投递以前是死代码 —— 点名的 workspace 本机没有就直接 return，
        //   lanAgents 那条分支永远走不到 ✗。现在：先查局域网已注册 agent，投递成功就返回。
        if (route.offlineWord) {
          // ★ F2（2026-12-31 用户规则）：目标只有离线注册 → 明确报无法送达，拒绝猜投
          const t0 = (route.offlineHits || [])[0] || {};
          const where = String(t0.ipPort || String(t0.injectUrl || '').replace(/^http:\/\//, ''));
          const seen = t0.lastSeen || t0.beat || 0;
          const ago = seen ? Math.max(1, Math.round((Date.now() - seen) / 60000)) : 0;
          await reply(chatId, '无法送达', `「${route.offlineWord}」${where ? `（${where}）` : ''} 只有离线注册${ago ? `（最后在线 ${ago} 分钟前）` : ''}——拒绝猜投给其他同名会话。\n可选：等它上线再发 / 用 @在线工作区名 指定别的目标`);
          return;
        }
        if (route.unknownSlash) {
          await reply(chatId, '未知命令', `没有匹配「/${route.missed}」的会话，不猜投。\n指定会话用：@工作区名 或 /工作区名；命令：/ping /who /sessions /aliases /setalias /status /help /switch /resume`);
          return;
        }
        if (route.missed) {
          // ★ B-6 修复：裸名跨机查找先判唯一——同名多 agent → 返回候选，绝不猜
          const missedCands = lanMatchesByName(route.missed);
          if (missedCands.length > 1) {
            await reply(chatId, '目标名歧义', missedCands.map((v) => `${v.workspace} @ ${ipPortOf(v.injectUrl)}`).join('\n') + '\n请用 workspace:port 指定（如 temp.8900）');
            return;
          }
          const lanHit = missedCands[0];
          if (lanHit && lanHit.injectUrl) {
            const inj = await lanInject(lanHit.injectUrl, lanHit.token, route.text, chatId, 6000, imagePayload, lanHit.sshPublicKey);
            if (inj.ok) {
              // 端点自己执行掉的命令 → 把回执原样带回去（不然手机只看到“已投递”）
              if (inj.reply) await reply(chatId, inj.handled ? '命令已执行 ✅' : 'pi ✅', inj.reply);
              else await reply(chatId, `已投递 → @${route.missed}（局域网）`, route.text.slice(0, 160));
              log(`局域网投递成功：${route.missed} -> ${lanHit.injectUrl}`);
              return;
            }
            log(`局域网投递失败：${route.missed} -> ${lanHit.injectUrl}（${inj.error || inj.status}）（继续报错，不静默）`);
          }
          await reply(chatId, '没找到工作区',
            `没有匹配「${route.missed}」的 pi 会话。\n` +
              (lanAgents.size ? `\n已注册的局域网 agent：${[...lanAgents.keys()].join(', ')}\n` : '\n（局域网里没有注册的 agent）\n') +
              `\n` + fmtSessions(route.sessions));
          return;
        }
        // 策略：**未指定 @工作区名 的消息一律忽略**（不进 bot → 不烧 token）；可用 feishu.json 的 requireAddress:false 改回"投给最新会话"
        const requireAddress = cur.requireAddress !== false;
        if (!route.addressed && requireAddress) {
          log(`忽略未指定工作区的消息：${route.text.slice(0, 40)}`);
          if (cur.unaddressedHint !== false) {
            // ★ 免@对号入座提示：告诉用户可以用别名（不用打 @ 弹窗）
            const live = liveSessions();
            const aliasLines = live.filter((s)=>s.alias && !/\.NUL$/i.test(s.alias)).slice(0,4).map((s)=>`  ${s.alias} 你的问题`);
            await reply(chatId, '已忽略（未指定工作区）',
              `这条没指定会话，已忽略（**不消耗 token**）。\n\n两种发法（都不用打 @ 弹窗）：\n  ① 直接发别名：小红 你的问题（免@对号入座）\n  ② 或带 @：@工作区名 你的问题\n\n本机可用别名：\n` + (aliasLines.length ? aliasLines.join('\n') : '（用 /feishu-sync alias 小红 设一个）'));
          }
          return;
        }
        const tgt = route.session;
        // ★ 空内容守卫：别名/前缀剥完没剩内容（如只发了“小明”）→ 告知，不入队丢消息
        if (!String(route.text || '').trim()) {
          await reply(chatId, '内容为空', '只看到名字，没看到要发的内容。\n示例：小明 帮我看下日志');
          return;
        }
        if (tgt) log(`路由 → @${tgt.workspace}（端口 ${tgt.port}）：${route.text.slice(0, 60)}`);
        queue.push(async () => {
          // 先看局域网里有没有同名 workspace 的 agent（没有本地会话时）
          if (!tgt) {
            // ★ B-6 修复：裸名查找先判唯一（同名多 → 候选，绝不猜）
            const wsCands = lanMatchesByName(route.workspace || '');
            if (wsCands.length > 1) {
              await reply(chatId, '目标名歧义', wsCands.map((v) => `${v.workspace} @ ${ipPortOf(v.injectUrl)}`).join('\n') + '\n请用 workspace:port 指定');
              return;
            }
            const lan = wsCands[0];
            if (lan) {
              const inj = await lanInject(lan.injectUrl, lan.token, route.text, chatId, 6000, imagePayload, lan.sshPublicKey);
              if (inj.ok) {
                if (inj.reply) await reply(chatId, inj.handled ? '命令已执行 ✅' : 'pi ✅', inj.reply);
                else await reply(chatId, '已投递 → @' + route.workspace + '（局域网）', route.text.slice(0, 160));
                return;
              }
              log('局域网 agent 投递失败，回退本地：' + route.workspace);
            }
            // ★ BUG-07 修复：入队时携带 session_id（如果目标 agent 有注册 session）
            const targetWs = String(route.workspace || '');
            if (!targetWs) { await reply(chatId, '无法定位目标', '没有解析出目标工作区，拒绝入队 default 队列（防错投）。请用 工作区名:端口 指定，如 temp:8900'); return; }
            const targetAgent = lanMatchesByName(targetWs)[0];   // ★ B-6：唯一性已由上方 guard 保证，这里只取单命中
            const targetSession = targetAgent ? targetAgent.session : '';
            // ★ 2026-12-28 入队 key 改 ip:port（从目标 agent 的 injectUrl 提取；拿不到回退纯 ws）
            const inboxKey = targetAgent ? ipPortOf(targetAgent.injectUrl) : targetWs;
            const arr = lanInbox.get(inboxKey) || [];
            // ★ 2026-12-27 修：入队必须带 id（否则 lease_token=lease_undefined → ACK 失败 → 反复重入队）
            const msgId = ++msgIdCounter;
            arr.push({ id: msgId, text: route.text, chatId, sessionId: targetSession, image: imagePayload || undefined, createdAt: Date.now(), leasedAt: null, ackedAt: null });
            lanInbox.set(inboxKey, arr);
            scheduleSnapshot();
          }
          // ★ 修跨机投递（2026-12-25）：路由命中 tgt 但端点在远端（如 Linux 机）时，
          //   injectToSession 用 127.0.0.1 探的是桥本机 → 必败 → 误报"无会话,另起进程" ✗
          //   正解：lanAgents 有同 workspace 的 injectUrl（远端地址）→ 优先跨机 lanInject
          let inj = { ok: false };
          // ★ 2026-12-30 修复：按路由命中的身份（ipPort/injectUrl）精确定位，不再裸名重查
          const lanForTgt = tgt ? resolveLanAgent(tgt) : null;
          if (lanForTgt && lanForTgt.injectUrl) {
            inj = await lanInject(lanForTgt.injectUrl, lanForTgt.token, route.text, chatId, 6000, imagePayload, lanForTgt.sshPublicKey);
            if (inj.ok) log(`跨机投递成功（${tgt.workspace} → ${lanForTgt.injectUrl}）`);
            else {
              // ★ 2026-12-25 pull 模式兜底（macOS 本地网络权限 → 桥进程连不到局域网）：
              //   跨机 push 失败 → 入 pull 队列，由本机扩展主动 long-poll 拉取（方向: 本机→桥，已验证通）
              //   不再回退 injectToSession(127.0.0.1 会误投到 mac 本地其他会话) / 无头 pi ✗
              // ★ 2026-12-28 入队 key 改 ip:port（从 lanForTgt 的 injectUrl 提取；拿不到回退纯 ws）
              const inboxKey = lanForTgt ? ipPortOf(lanForTgt.injectUrl) : String(tgt?.workspace || route.workspace || 'default');
              const arr = lanInbox.get(inboxKey) || [];
              // ★ 2026-12-27 修：入队必须带 id（否则 lease_token=lease_undefined → ACK 失败 → 反复重入队）
              const msgId = ++msgIdCounter;
              // ★ B-4/B-8 修复：这处入队原本漏 sessionId（push 失败路径 session 路由静默丢）+ 没带图片
              arr.push({ id: msgId, text: route.text, chatId, sessionId: lanForTgt.session || '', image: imagePayload || undefined, createdAt: Date.now(), leasedAt: null, ackedAt: null });
              lanInbox.set(inboxKey, arr);
              scheduleSnapshot();
              log(`跨机投递失败（${lanForTgt.injectUrl}：${inj.error || inj.status}）→ 已入 pull 队列（${inboxKey}，共 ${arr.length} 条）`);
              await reply(chatId, `已收到 → @${tgt?.workspace || route.workspace}`,
                `${route.text.slice(0, 160)}\n\n（本机扩展会自动拉取并注入，稍等）`);
              return;
            }
          }
          if (!inj.ok) inj = await injectToSession(route.text, chatId, tgt && tgt.port);
          if (inj.ok) {
            // 端点自己处理掉的命令（/name 等）→ 直推它给出的回执，不再糊一大段镜像状态 ✓
            if (inj.reply) {
              await reply(chatId, inj.handled ? '命令已执行 ✅' : 'pi ✅', inj.reply);
              return;
            }
            // 回执里直接显示目标会话的镜像状态 —— 否则"没收到回答"根本看不出原因（踩过）
            // ★ 修复：mirror 字段未从扩展暴露，默认视为开启（避免误报"旧版扩展"）
            // ★ B-7 修复：tgt 可能为 null（本机注入成功但无本地会话命中）——旧代码 tgt.mirror 直接空指针崩溃，
            //   而下一行 reply 却写了 tgt ? 守卫（自相矛盾）。崩溃在 queue 工作区 = 未处理 rejection，消息静默丢。
            const mState = tgt ? (tgt.mirror === false ? '❌ 关' : '✅ 开') : '未知';
            const mMode = tgt?.mode || 'feishu';
            const warn = !tgt ? ''
              : (tgt.mirror === false)
                ? '\n⚠️ 该会话的镜像已关闭 → 回答不会推给你（在那个窗口里跑 /feishu-sync on）'
                : (tgt.mirror === undefined
                    ? '\n⚠️ 该会话跑的是旧版扩展 → 回答可能不会推回；在那个窗口里 /reload 一次'
                    : '');
            await reply(chatId, tgt ? `已投递 → @${tgt.workspace}` : '已投递',
              `${route.text.slice(0, 160)}${inj.queued ? '\n（pi 正在忙，已排队）' : ''}\n\n镜像=${mState} 模式=${mMode} 端口=${tgt?.port ?? '?'}${warn}${ahead ? `\n（前面还有 ${ahead} 条）` : ''}`);
            return;
          }
          await reply(chatId, 'pi 运行中（无会话，另起进程）', `收到：${route.text.slice(0, 200)}${ahead ? `\n（前面还有 ${ahead} 个任务）` : ''}`);
          const r = await runPi(route.text);
          const body = r.ok ? r.text.replace(/\n_elapsed:(\d+)s$/, `\n\n⏱ ${r.text.match(/_elapsed:(\d+)s/)?.[1]}s`) : r.text;
          await reply(chatId, r.ok ? `pi ✅` : 'pi ❌', body);
        });
        log('入队:', text.slice(0, 60));
        setImmediate(pump);
      } catch (e) { log('事件处理异常:', e?.message || e); }
    },
  });

  beat();
  setInterval(beat, 30_000);   // 不 unref：否则 WS 一断进程就没 handle，会静默退出（踩过）
  // 自更新：每 30 秒看自己的源文件有没有变；变了就退出，由 supervisor 拉起新版本（这样改代码不再需要手动重启）
  const SELF = path.join(__dirname, 'feishu-bridge.mjs');
  let selfMtime = 0;
  try { selfMtime = fs.statSync(SELF).mtimeMs; } catch {}
  setInterval(() => {
    try {
      const m = fs.statSync(SELF).mtimeMs;
      if (selfMtime && m !== selfMtime) {
        log(`检测到代码更新（mtime ${selfMtime} → ${m}）→ 退出，supervisor 会拉起新版本`);
        process.exit(0);
      }
    } catch {}
  }, 30_000);
  const ws = new Lark.WSClient({ ...cfg, loggerLevel: Lark.LoggerLevel.info });
  await ws.start({ eventDispatcher: dispatcher });
  log(`飞书桥已连接（appId=${cfg.appId.slice(0, 8)}…，白名单 ${cfg.allow.length} 人）。`);
  log('自检清单（连上≠能收消息，缺一项就收不到）：');
  log('  1) 开发者后台 → 事件与回调 → 订阅方式 = 使用长连接接收事件');
  log('  2) 同一页 → 添加事件：接收消息 im.message.receive_v1');
  log('  3) 权限：im:message（读取）+ im:message:send_as_bot（发送）');
  log('  4) 权限/事件改过之后必须【创建版本并发布】才生效');
  log('  5) 机器人要在会话里：私聊它、或在群里 @它');
  log('接下来从手机发一条消息；我只读日志就能拿到你的 open_id。');
  process.on('unhandledRejection', (e) => log('unhandledRejection:', e?.message || e));
  process.on('uncaughtException', (e) => { log('uncaughtException:', e?.stack || e?.message || e); process.exitCode = 1; });
  process.on('exit', (code) => log(`bridge 退出，code=${code}`));
}

/* ---------------- 入口 ---------------- */

// —— 排障自测（不连飞书）：看路由决策 / 试注入某端口 ——
if (process.argv.includes('--route-test')) {
  const q = process.argv[process.argv.indexOf('--route-test') + 1] || '';
  const live = liveSessions();
  console.log('活着的会话：');
  console.log(fmtSessions(live));
  const r = pickTarget(q);
  console.log('\n输入:', JSON.stringify(q));
  console.log('路由 →', r.missed ? `❌ 没找到「${r.missed}」` : (r.addressed ? `@${r.session.workspace}（端口 ${r.session.port}）` : '（未带 @工作区名）'));
  const reqAddr = (loadConfig().requireAddress !== false);
  console.log('策略 →', r.missed
    ? '回「没找到」+ 列出可选会话（零 token）'
    : (r.addressed ? '投递并执行 ✓' : (reqAddr ? '❌ 忽略（不进 bot，不烧 token）' : '投给最新会话（requireAddress=false）')));
  console.log('注入文本:', JSON.stringify(r.text));
  process.exit(0);
}
if (process.argv.includes('--inject-test')) {
  const i = process.argv.indexOf('--inject-test');
  const port = process.argv[i + 1];
  const text = process.argv[i + 2] || '注入自测';
  const inj = await injectToSession(text, 'oc_test', port);
  console.log(inj.ok ? `✅ 注入到 ${port} 成功${inj.reply ? `（回执：${inj.reply}）` : ''}` : `❌ 注入 ${port} 失败`);
  process.exit(inj.ok ? 0 : 1);
}

const mode = process.argv[2] || '--run';
if (mode === '--setup') {
  console.log(`npm install --prefix "${depsDir()}" @larksuiteoapi/node-sdk`);
} else if (mode === '--whoami') {
  const Lark = requireLark();
  const cfg = loadConfig();
  if (!cfg.appId || !cfg.appSecret) { console.error('缺凭据，先 --login'); process.exit(1); }
  const client = new Lark.Client({ appId: cfg.appId, appSecret: cfg.appSecret, appType: Lark.AppType.SelfBuild, domain: Lark.Domain.Feishu });
  const chats = await client.im.chat.list({ params: { page_size: 20 } }).catch((e) => ({ code: -1, msg: e.message }));
  console.log('appId:', cfg.appId);
  console.log('允许名单:', cfg.allow?.length ? cfg.allow.join(', ') : '(空：首条消息会回显你的 open_id)');
  console.log('机器人所在会话:', JSON.stringify(chats?.data?.items?.map((c) => ({ name: c.name, chat_id: c.chat_id })) || chats, null, 2));
} else if (mode === '--ensure-deps') {
  requireLark();
  console.log(`依赖就绪（缓存目录：${depsDir()}）—— 可随时删除，下次自动重下`);
} else if (mode === '--login') {
  requireLark(); await doLogin(requireLark());
} else if (mode === '--run') {
  await doRun(requireLark());
} else {
  console.error('用法: feishu-bridge.mjs --setup | --login | --run');
  process.exit(1);
}
