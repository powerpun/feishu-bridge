// 用途 | feishu client 配置: 桥地址自动发现 + 工作区/端口解析 + 持久化 | 验收 node scripts/client/config.mjs --selftest
// 换机器零硬编码: 桥地址优先 $PI_BRIDGE_URL, 否则 UDP 自动发现(bridge-lan probeBridge), 都没有→报错不猜
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(__dirname, '..', '..');
const CONFIG_FILE = path.join(SKILL_ROOT, '.state', 'client.json');

/** 读配置(无则空对象) */
export function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
}
/** 写配置(合并) */
export function saveConfig(patch) {
  const cur = loadConfig();
  const next = { ...cur, ...patch };
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 1));
  return next;
}

/** 工作区名 = basename(cwd), 与桥侧一致 */
export function workspaceFromCwd(cwd = process.cwd()) {
  return path.basename(cwd.replace(/[\\/]+$/, '')) || 'default';
}

/** 解析桥地址: $PI_BRIDGE_URL > 配置缓存 > UDP 自动发现 */
export async function resolveBridge({ timeoutMs = 1500 } = {}) {
  if (process.env.PI_BRIDGE_URL) return { url: process.env.PI_BRIDGE_URL.replace(/\/+$/, ''), source: 'env' };
  const cfg = loadConfig();
  if (cfg.bridgeUrl) return { url: cfg.bridgeUrl.replace(/\/+$/, ''), source: 'cache' };
  // UDP 自动发现(复用 bridge-lan 的 probeBridge)
  try {
    const { probeBridge } = await import('../bridge-lan.mjs');
    const r = await probeBridge({ timeoutMs });
    if (r && r.port) {
      // ★ 优先用响应里的 IP(bridge-lan 已带 ip 字段); 无 IP 才退回主机名
      const host = r.ip || (r.name && !r.name.endsWith('.local') ? r.name : null);
      const url = host ? `http://${host}:${r.port}` : null;
      if (url) saveConfig({ bridgeUrl: url, bridgeName: r.name, bridgeIp: r.ip, agents: r.agents });
      return { url, source: url ? 'discovery' : 'none', name: r.name, ip: r.ip, agents: r.agents };
    }
  } catch { /* 探测失败不猜 */ }
  return { url: null, source: 'none' };
}

/** 完整客户端配置(一次解析全部) */
export async function clientConfig(overrides = {}) {
  const bridge = await resolveBridge();
  const cwd = overrides.cwd || process.env.PI_GATEWAY_CWD || process.cwd();
  return {
    bridgeUrl: overrides.bridgeUrl || bridge.url,
    bridgeSource: bridge.source,
    workspace: overrides.workspace || workspaceFromCwd(cwd),
    cwd,
    injectPort: Number(overrides.injectPort || process.env.FEISHU_INJECT_PORT || 8899),
    // 本机局域网 IP(注册 injectUrl 用)
    localIp: overrides.localIp || detectLocalIp(),
  };
}

/** 探测本机局域网 IPv4(排除 127.0.0.1 / docker / vpn 常见段) */
export function detectLocalIp() {
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const a of list || []) {
      if (!a || a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address;
      if (/^(172\.(1[6-9]|2\d|3[01])\.|192\.168\.|10\.)/.test(ip)) return ip;
    }
  }
  return '127.0.0.1';
}

// ── selftest(仅直接运行本文件时; import 时不跑) ──
const isDirectRun = process.argv[1] && process.argv[1].endsWith('config.mjs');
if (isDirectRun && process.argv.includes('--selftest')) {
  console.log('=== client config selftest ===');
  let pass = 0, total = 0;
  const t = (n, f) => { total++; try { f(); console.log('✅', n); pass++; } catch (e) { console.log('❌', n, e.message); } };

  t('workspaceFromCwd 取 basename', () => {
    if (workspaceFromCwd('/tmp/pi/AIgateway') !== 'AIgateway') throw new Error('bad');
    if (workspaceFromCwd('/a/b/c/') !== 'c') throw new Error('trailing slash');
  });
  t('detectLocalIp 返回合法 IPv4', () => {
    const ip = detectLocalIp();
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error('bad ip: ' + ip);
  });
  t('loadConfig/saveConfig 往返', () => {
    saveConfig({ _test: 1 });
    if (loadConfig()._test !== 1) throw new Error('roundtrip');
  });

  (async () => {
    total++;
    try {
      const c = await clientConfig({ cwd: '/tmp/pi/AIgateway' });
      if (!c.workspace || c.workspace !== 'AIgateway') throw new Error('workspace');
      console.log('✅ clientConfig 解析:', JSON.stringify({ ws: c.workspace, bridge: c.bridgeUrl, src: c.bridgeSource, ip: c.localIp }));
      pass++;
    } catch (e) { console.log('❌ clientConfig:', e.message); }
    console.log(`结果: ${pass}/${total}`);
    process.exit(pass === total ? 0 : 1);
  })();
}