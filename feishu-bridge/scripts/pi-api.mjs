// pi ↔ 桥 的最小 HTTP 客户端（**只用 Node 发请求**，别用 curl 传中文）
// 为什么：Git Bash 调 Windows 版 curl.exe 时，argv 会按 ANSI 代码页(936/GBK)转码 →
//         中文进到 pi/飞书就是乱码（2026-12-05 踩过）。Node 里 JSON.stringify 永远是 UTF-8 ✓
//
// 用法：
//   node pi-api.mjs send   "<文本>"                     # 让桥把文本推到飞书
//   node pi-api.mjs inject <host:port 或 url> "<文本>"   # 注入到该会话（/reload 也能这么发）
//   node pi-api.mjs health <host:port 或 url>
//   node pi-api.mjs reload <host:port 或 url>            # = inject "/reload"
// 环境变量：PI_BRIDGE_URL（默认 http://127.0.0.1:8799）
// node pi-api.mjs webai <host:port> <site> "<问题>" [sameChat]   → 走苹果机上的 webai 桥问网页版 AI
const [cmd, ...rest] = process.argv.slice(2);
const BRIDGE = (process.env.PI_BRIDGE_URL || 'http://127.0.0.1:8799').replace(/\/+$/, '');
const TOKEN = process.env.PI_FEISHU_INJECT_TOKEN || '';

const base = (x) => (/^https?:\/\//.test(x) ? x.replace(/\/+$/, '') : `http://${x}`);
const post = async (url, obj) => {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(obj),           // ← UTF-8，不经 shell
    signal: AbortSignal.timeout(10000),
  });
  const text = await r.text();
  return `HTTP ${r.status} ${text.slice(0, 400)}`;
};
const get = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
  return `HTTP ${r.status} ${(await r.text()).slice(0, 400)}`;
};

let out;
if (cmd === 'send') out = await post(`${BRIDGE}/send`, { text: rest.join(' ') });
else if (cmd === 'inject') out = await post(`${base(rest[0])}/inject`, { text: rest.slice(1).join(' '), token: TOKEN });
else if (cmd === 'reload') out = await post(`${base(rest[0])}/inject`, { text: '/reload', token: TOKEN });
else if (cmd === 'health') out = await get(`${base(rest[0])}/health`);
else if (cmd === 'webai') {
  const [host, site, ...q] = rest;
  const r = await fetch(`${base(host)}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'x-webai-token': process.env.PI_WEBAI_TOKEN || '' },
    body: JSON.stringify({ site, message: q.join(' '), timeout: 240 }),
    signal: AbortSignal.timeout(340000),
  });
  const j = await r.json();
  out = j.ok ? `✅ ${site}: ${j.answer}\n（${j.seconds}s，落盘 ${j.run || '-'}）` : `❌ ${j.error}${j.before ? `\n before=${j.before}` : ''}${j.after ? `\n after=${j.after}` : ''}`;
}
else {
  console.log('用法: node pi-api.mjs send|inject|reload|health [...]');
  process.exit(1);
}
console.log(out);
