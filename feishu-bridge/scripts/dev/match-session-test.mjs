#!/usr/bin/env node
// 飞书路由匹配回归（纯离线 ✓ 不连飞书、不起服务）
//
//   node scripts/dev/match-session-test.mjs
//
// 验的是"任务切片"的核心：同目录开多个 pi 会话时，手机发 `@<名字>` 会不会点到**正确那个**。
// 别名约定：<workspace>.<session>，例如 skills.pdf；两种写法都要能命中：
//   @skills.pdf   （全名）
//   @pdf          （省略 workspace 前缀）
import { matchSession, composeAlias } from '../bridge-lan.mjs';

const sessions = [
  { workspace: 'skills', alias: 'skills.feishu', pid: 2, beat: 9, cwd: '/x/skills' },
  { workspace: 'skills', alias: 'skills.pdf', pid: 1, beat: 5, cwd: '/x/skills' },
  { workspace: 'rk3588', alias: 'rk3588.netlist', pid: 3, beat: 7, cwd: '/x/rk3588' },
];

const cases = [
  ['skills.pdf', 'skills.pdf'],
  ['pdf', 'skills.pdf'],
  ['skills.feishu', 'skills.feishu'],
  ['feishu', 'skills.feishu'],
  ['rk3588.netlist', 'rk3588.netlist'],
  ['netlist', 'rk3588.netlist'],
  ['rk3588', 'rk3588.netlist'],
  ['skills', 'skills.feishu'], // 同工作区多会话 → 心跳最新的那个
  ['nope', null],
  ['', null],
];

let bad = 0;
for (const [pat, want] of cases) {
  const hit = matchSession(sessions, pat);
  const got = hit ? hit.alias : null;
  const ok = got === want;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} @${pat || '(空)'} → ${got}  (want ${want})`);
}

const aliasCases = [
  [['skills', 'pdf', 1], 'skills.pdf'],
  [['skills', '', 93412], 'skills.3412'],
  [['', 'x', 1], 'x'],
  [['skills', '带 空格 的名字', 1], 'skills.带-空格-的名字'],
];
for (const [args, want] of aliasCases) {
  const got = composeAlias(...args);
  const ok = got === want;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} composeAlias(${JSON.stringify(args)}) → ${got}  (want ${want})`);
}

console.log(`\n${bad ? '✗' : '✓'} ${cases.length + aliasCases.length - bad} pass, ${bad} fail`);
process.exit(bad ? 1 : 0);
