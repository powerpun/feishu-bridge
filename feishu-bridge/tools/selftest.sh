#!/usr/bin/env bash
# PURPOSE feishu-bridge self-test suite | INPUT none (run from skill root) | OUTPUT health report | VERIFY bash tools/selftest.sh | FITS pre-release validation, client onboarding, troubleshooting | SCOPE project-local

set -uo pipefail

LIVE=0
JSON=0
for a in "$@"; do
  case "$a" in
    --live) LIVE=1 ;;
    --json) JSON=1 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
  esac
done

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL="$(dirname "$HERE")"

pass=0; fail=0; warn=0
declare -a ROWS

row() {
  case "$1" in
    ok)   pass=$((pass+1)); mark="✅" ;;
    fail) fail=$((fail+1)); mark="❌" ;;
    *)    warn=$((warn+1)); mark="⚠️ " ;;
  esac
  ROWS+=("$mark|$2|$3")
  [ "$JSON" = 1 ] || printf '  %s %-34s %s\n' "$mark" "$2" "$3"
}

hr() { [ "$JSON" = 1 ] || printf '  %s\n' "$(printf '─%.0s' {1..60})"; }

[ "$JSON" = 1 ] || {
  echo "== feishu-bridge 自检 =="
  echo "  技能: $SKILL"
  echo
}

# ① 依赖检查
[ "$JSON" = 1 ] || { echo "① 依赖检查"; hr; }

if command -v node &>/dev/null; then
  NODE_VER=$(node --version 2>/dev/null | sed 's/^v//')
  NODE_MAJOR=$(echo "$NODE_VER" | cut -d. -f1)
  if [ "$NODE_MAJOR" -ge 18 ]; then
    row ok "Node.js" "v$NODE_VER (≥18 ✓)"
  else
    row fail "Node.js" "v$NODE_VER (需 ≥18)"
  fi
else
  row fail "Node.js" "未找到"
fi

if command -v python3 &>/dev/null; then
  PY_VER=$(python3 --version 2>&1 | awk '{print $2}')
  row ok "Python 3" "v$PY_VER (harness-install 需要)"
else
  row warn "Python 3" "未找到（仅 harness-install.sh 需要）"
fi

if command -v curl &>/dev/null; then
  row ok "curl" "已安装"
else
  row fail "curl" "未找到"
fi

# ② 关键文件语法检查
[ "$JSON" = 1 ] || { echo; echo "② 关键文件语法检查"; hr; }

for f in scripts/bridge-lan.mjs scripts/feishu-bridge.mjs scripts/client/client.mjs scripts/remote-agent.mjs; do
  if [ -f "$SKILL/$f" ]; then
    if node -c "$SKILL/$f" 2>/dev/null; then
      row ok "$f" "语法正确"
    else
      row fail "$f" "语法错误"
    fi
  else
    row warn "$f" "文件不存在"
  fi
done

if [ -f "$SKILL/extensions/feishu-sync.ts" ]; then
  if node --experimental-strip-types -c "$SKILL/extensions/feishu-sync.ts" 2>/dev/null; then
    row ok "extensions/feishu-sync.ts" "语法正确"
  else
    row fail "extensions/feishu-sync.ts" "语法错误"
  fi
else
  row warn "extensions/feishu-sync.ts" "文件不存在"
fi

# ③ 安全修复验证
[ "$JSON" = 1 ] || { echo; echo "③ 安全修复验证"; hr; }

if grep -q "spawn('pi'" "$SKILL/scripts/client/client.mjs" 2>/dev/null; then
  row ok "BUG-01 修复" "client.mjs 使用 spawn 而非 execSync"
else
  row fail "BUG-01 修复" "client.mjs 仍使用 execSync（安全风险）"
fi

if grep -q "PI_FEISHU_INJECT_TOKEN" "$SKILL/extensions/feishu-sync.ts" 2>/dev/null; then
  row ok "BUG-02 修复" "注入端点强制 token 验证"
else
  row fail "BUG-02 修复" "注入端点未强制 token（安全风险）"
fi

if grep -q "requireAuth" "$SKILL/scripts/bridge-lan.mjs" 2>/dev/null; then
  row ok "BUG-03 修复" "桥 HTTP 鉴权中间件已植入"
else
  row fail "BUG-03 修复" "桥 HTTP 无鉴权（安全风险）"
fi

# ③-b 真实 HTTP 负向测试（替代 grep 自证：任何一项失败即判 fail）
if node "$SKILL/tools/negative-test.mjs" > /tmp/feishu-bridge-negative.log 2>&1; then
  row ok "负向测试门禁" "401/403/越权/正常路径 全部实测通过"
else
  row fail "负向测试门禁" "真实 HTTP 断言失败，详见 /tmp/feishu-bridge-negative.log"
  cat /tmp/feishu-bridge-negative.log
fi

# ④ 注入端点检查（本机）
[ "$JSON" = 1 ] || { echo; echo "④ 注入端点检查"; hr; }

if curl -s --max-time 2 http://127.0.0.1:8899/health &>/dev/null; then
  HEALTH=$(curl -s http://127.0.0.1:8899/health 2>/dev/null)
  WS=$(echo "$HEALTH" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('workspace','?'))" 2>/dev/null || echo "?")
  row ok "注入端点 8899" "运行中 (workspace=$WS)"
else
  row warn "注入端点 8899" "未运行（pi 里 /reload 了吗？）"
fi

# ⑤ 桥连接检查
[ "$JSON" = 1 ] || { echo; echo "⑤ 桥连接检查"; hr; }

BRIDGE_URL="${PI_BRIDGE_URL:-}"
if [ -z "$BRIDGE_URL" ]; then
  BRIDGE_URL="$(cd "$SKILL" && node -e "import('./scripts/client/config.mjs').then(async m=>{const r=await m.resolveBridge();console.log((r&&r.url)||'')}).catch(()=>console.log(''))" 2>/dev/null)"
fi

if [ -n "$BRIDGE_URL" ]; then
  if curl -s --max-time 3 "$BRIDGE_URL/health" &>/dev/null; then
    HEALTH=$(curl -s "$BRIDGE_URL/health" 2>/dev/null)
    AGENTS=$(echo "$HEALTH" | python3 -c "import sys,json; d=json.load(sys.stdin); print(d.get('agents',0))" 2>/dev/null || echo "?")
    row ok "桥 $BRIDGE_URL" "健康 (agents=$AGENTS)"
  else
    row fail "桥 $BRIDGE_URL" "不可达"
  fi
else
  row warn "桥" "未发现（设 PI_BRIDGE_URL=http://<桥>:8799）"
fi

# ⑥ 注册状态检查
[ "$JSON" = 1 ] || { echo; echo "⑥ 注册状态检查"; hr; }

if [ -n "$BRIDGE_URL" ] && curl -s --max-time 3 "$BRIDGE_URL/agents" &>/dev/null; then
  AGENTS=$(curl -s "$BRIDGE_URL/agents" 2>/dev/null | python3 -c "import sys,json; d=json.load(sys.stdin); [print(f\"  {a.get('workspace','?')} ({a.get('alias','')})\") for a in d.get('agents',[])]" 2>/dev/null || echo "")
  if [ -n "$AGENTS" ]; then
    row ok "已注册 agent" "$AGENTS"
  else
    row warn "已注册 agent" "无（跑 harness-install.sh --install 或扩展自动注册）"
  fi
else
  row warn "注册状态" "桥不可达，无法检查"
fi

# ⑦ Live 测试（可选）
if [ "$LIVE" = 1 ]; then
  [ "$JSON" = 1 ] || { echo; echo "⑦ Live 测试（真机，消耗 token）"; hr; }
  
  if [ -n "$BRIDGE_URL" ]; then
    TEST_MSG="selftest-push-$(date +%s)"
    if curl -s --max-time 5 -X POST "$BRIDGE_URL/send" -H "Content-Type: application/json" -d "{\"text\":\"$TEST_MSG\"}" &>/dev/null; then
      row ok "Push 测试" "消息已发送到桥"
    else
      row fail "Push 测试" "发送失败"
    fi
    
    PULL_RESULT=$(curl -s --max-time 5 "$BRIDGE_URL/pull?workspace=selftest&wait=0" 2>/dev/null || echo "")
    if echo "$PULL_RESULT" | grep -q "text"; then
      row ok "Pull 测试" "拉取成功"
    else
      row warn "Pull 测试" "无消息或拉取失败"
    fi
  else
    row warn "Live 测试" "桥不可达，跳过"
  fi
fi

# 汇总
[ "$JSON" = 1 ] || { echo; hr; }
TOTAL=$((pass + fail + warn))
[ "$JSON" = 1 ] || printf '结果: %d/%d 通过' "$pass" "$TOTAL"
[ "$fail" -gt 0 ] && [ "$JSON" = 1 ] || printf ', %d 失败' "$fail"
[ "$warn" -gt 0 ] && [ "$JSON" = 1 ] || printf ', %d 警告' "$warn"
echo

if [ "$fail" -gt 0 ]; then
  exit 1
fi
exit 0
