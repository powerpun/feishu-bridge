// feishu-inbox —— 任何 agent（codebuddy / pi / 别的）用 pull 方式收飞书消息
//   node feishu-inbox.mjs --workspace router --wait 120
//   有消息 → 打印正文（退出码 0）；超时 → 退出码 1
//   桥地址：优先 $PI_BRIDGE_URL，否则 http://127.0.0.1:8799
const args = process.argv.slice(2);
const get = (k, d) => {
  const i = args.indexOf('--' + k);
  return i >= 0 ? args[i + 1] : d;
};
const ws = get('workspace', 'default');
const wait = Number(get('wait', 60));
const base = process.env.PI_BRIDGE_URL || 'http://127.0.0.1:8799';

const url = base + '/pull?workspace=' + encodeURIComponent(ws) + '&wait=' + wait;
try {
  const r = await fetch(url, { signal: AbortSignal.timeout((wait + 15) * 1000) });
  const j = await r.json();
  if (j && j.text) { process.stdout.write(j.text + '\n'); process.exit(0); }
  process.stderr.write('(无消息)\n');
  process.exit(1);
} catch (e) {
  process.stderr.write('桥不可达：' + (e.message || e) + '\n');
  process.exit(2);
}
