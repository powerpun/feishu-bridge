// remote-agent — pull from feishu bridge, process with pi -p, send result back
// Usage: node remote-agent.mjs --workspace AIgateway [--wait 60]
import { spawn } from "node:child_process";

const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf("--" + k); return i >= 0 ? args[i + 1] : d; };
const ws = get("workspace", "AIgateway");
const waitSec = Number(get("wait", 60));
const BRIDGE = process.env.PI_BRIDGE_URL || "http://127.0.0.1:8799";
const CWD = process.env.PI_GATEWAY_CWD || process.cwd();
const TOKEN = process.env.PI_BRIDGE_TOKEN || "";
function bridgeHeaders(extra = {}) {
  const h = { ...extra };
  if (TOKEN) h["Authorization"] = `Bearer ${TOKEN}`;
  return h;
}

async function pullMessage() {
  try {
    const r = await fetch(`${BRIDGE}/pull?workspace=${encodeURIComponent(ws)}&wait=${waitSec}`, { headers: bridgeHeaders(), signal: AbortSignal.timeout((waitSec + 15) * 1000) });
    const j = await r.json();
    return j && j.text ? j.text : null;
  } catch (e) { console.error("[remote-agent] pull error:", e.message); return null; }
}

async function sendResult(text) {
  try {
    await fetch(`${BRIDGE}/send`, { method: "POST", headers: bridgeHeaders({ "Content-Type": "application/json" }), body: JSON.stringify({ text }), signal: AbortSignal.timeout(10000) });
    console.log(`[remote-agent] sent ${text.length} chars back to bridge`);
  } catch (e) { console.error("[remote-agent] send error:", e.message); }
}

async function processWithPi(prompt) {
  return new Promise((resolve) => {
    const child = spawn('pi', ['-p', prompt], {
      cwd: CWD,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGTERM'), 120000);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        resolve(`[error] pi execution failed (exit ${code}): ${stderr.trim() || 'unknown'}`);
      } else {
        resolve(stdout.trim());
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve(`[error] pi execution failed: ${err.message}`);
    });
  });
}

console.log(`[remote-agent] workspace=${ws} bridge=${BRIDGE} cwd=${CWD}`);
console.log(`[remote-agent] waiting for messages...`);

while (true) {
  const msg = await pullMessage();
  if (!msg) continue;
  console.log(`[remote-agent] got message (${msg.length} chars): ${msg.slice(0, 100)}`);
  
  const reply = await processWithPi(msg);
  console.log(`[remote-agent] pi response (${reply.length} chars)`);
  await sendResult(reply);
}
