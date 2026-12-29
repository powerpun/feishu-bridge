#!/usr/bin/env bash
# 用途 | feishu client 一键安装: 起注入端点常驻 + 注册到桥 + 各平台调度 | 验收 bash scripts/client/install.sh --status
# 换机器零配置: 桥地址自动发现或 PI_BRIDGE_URL; 工作区=basename(cwd); 本机IP自动探测
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_ROOT="$(cd "$HERE/../.." && pwd)"
CLIENT="$HERE/client.mjs"
CWD="${PI_GATEWAY_CWD:-$SKILL_ROOT}"
BRIDGE="${PI_BRIDGE_URL:-}"

say() { echo "$*"; }

# 解析桥地址: env 优先, 否则自动发现
resolve_bridge() {
  if [ -n "$BRIDGE" ]; then echo "$BRIDGE"; return; fi
  local disc
  disc="$(cd "$SKILL_ROOT" && node -e "
    import('./scripts/client/config.mjs').then(async m => {
      const r = await m.resolveBridge();
      console.log(r.url || '');
    }).catch(() => console.log(''));
  " 2>/dev/null)"
  echo "$disc"
}

case "${1:-}" in
  --status)
    say "=== feishu client 状态 ==="
    (cd "$SKILL_ROOT" && PI_BRIDGE_URL="$BRIDGE" node scripts/client/client.mjs status --cwd "$CWD")
    ;;
  --register)
    BRIDGE="$(resolve_bridge)"
    [ -z "$BRIDGE" ] && { say "❌ 未发现桥, 设 export PI_BRIDGE_URL=http://<桥>:8799"; exit 1; }
    say "注册到桥: $BRIDGE"
    (cd "$SKILL_ROOT" && PI_BRIDGE_URL="$BRIDGE" node scripts/client/client.mjs register --cwd "$CWD")
    ;;
  --serve)
    BRIDGE="$(resolve_bridge)"
    [ -z "$BRIDGE" ] && { say "❌ 未发现桥"; exit 1; }
    say "起注入端点(常驻): $BRIDGE"
    (cd "$SKILL_ROOT" && PI_BRIDGE_URL="$BRIDGE" setsid nohup node scripts/client/client.mjs serve --cwd "$CWD" > "$SKILL_ROOT/logs/feishu-client.log" 2>&1 < /dev/null &)
    say "已后台启动, 日志: $SKILL_ROOT/logs/feishu-client.log"
    ;;
  --agent)
    BRIDGE="$(resolve_bridge)"
    [ -z "$BRIDGE" ] && { say "❌ 未发现桥"; exit 1; }
    say "起 pull 循环(被动模式): $BRIDGE"
    (cd "$SKILL_ROOT" && PI_BRIDGE_URL="$BRIDGE" node scripts/client/client.mjs agent --cwd "$CWD")
    ;;
  --stop)
    say "停注入端点..."
    pkill -f "client.mjs serve" 2>/dev/null && say "已停" || say "未在跑"
    ;;
  --help|-h|*)
    say "用法: bash scripts/client/install.sh <命令>"
    say "  --status    看桥/注册状态"
    say "  --register  注册本工作区到桥"
    say "  --serve     起注入端点常驻(收桥推→pi→回传)"
    say "  --agent     pull 循环(无端点时被动拉)"
    say "  --stop      停注入端点"
    say ""
    say "环境变量: PI_BRIDGE_URL(桥地址) PI_GATEWAY_CWD(项目目录, 默认skill根)"
    say "零配置: 桥地址自动发现(UDP, 需桥带ip字段) / 工作区=basename(cwd) / 本机IP自动探测"
    ;;
esac