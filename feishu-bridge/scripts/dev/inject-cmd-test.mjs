// 注入端点命令分类回归（纯离线，不碰网络/不碰 pi）
//   node scripts/dev/inject-cmd-test.mjs
// 背景：飞书发回 /name 不生效 —— pi 的 prompt() 只派发**扩展命令**，
//       内置命令必须由 feishu-sync 的 /inject 端点自己执行。
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 扩展在 $PI_CODING_AGENT_DIR/extensions（默认 ~/.pi/agent/extensions），
// 而 skills 库根可能在别的盘 → 不能写死相对路径。
const here = path.dirname(fileURLToPath(import.meta.url));
const cands = [
  path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'), 'extensions', 'feishu-sync.ts'),
  path.resolve(here, '../../../../extensions/feishu-sync.ts'),
  path.join(os.homedir(), '.pi', 'agent', 'extensions', 'feishu-sync.ts'),
];
const extPath = cands.find((p) => fs.existsSync(p));
if (!extPath) {
  console.error('找不到 feishu-sync.ts，试过:\n' + cands.map((p) => '  ' + p).join('\n'));
  process.exit(1);
}
const { classifyCommand, UI_ONLY_COMMANDS } = await import(pathToFileURL(extPath).href);

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`✓ ${name}`); };

t('/name 带参数 → command(name,arg)', () => {
  const c = classifyCommand('/name pdf 切片');
  assert.equal(c.kind, 'command');
  assert.equal(c.name, 'name');
  assert.equal(c.arg, 'pdf 切片');
});

t('/name 不带参数 → arg 为空（= 查看当前名）', () => {
  assert.equal(classifyCommand('/name').arg, '');
  assert.equal(classifyCommand('/name   ').arg, '');
});

t('普通提问不误判', () => {
  for (const s of ['@skills 你好', '帮我看下 /etc/hosts', 'a/b', '//双斜杠不是命令', '/ 光一个斜杠']) {
    assert.equal(classifyCommand(s).kind, 'text', s);
  }
});

t('/skill:xxx 能识别（冒号保留在 name 里）', () => {
  const c = classifyCommand('/skill:graphify 看图');
  assert.equal(c.name, 'skill:graphify');
  assert.equal(c.arg, '看图');
});

t('/feishu-sync 走扩展命令分支', () => {
  assert.equal(classifyCommand('/feishu-sync off').name, 'feishu-sync');
});

t('UI-only 命令清单包含 /name 之外的那些坑', () => {
  for (const k of ['new', 'resume', 'compact', 'model', 'reload']) assert.ok(UI_ONLY_COMMANDS.includes(k), k);
  assert.ok(!UI_ONLY_COMMANDS.includes('name'), '/name 必须由端点直接执行，不能落进 UI-only 拒绝分支');
});

t('大小写不敏感', () => {
  assert.equal(classifyCommand('/NAME foo').name, 'name');
});

console.log(`\n✅ ${n} 组断言通过`);
