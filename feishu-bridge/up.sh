#!/usr/bin/env bash
# ---- english help ----
# up.sh — one-stop launcher for local agent services
# USAGE:
#   bash up.sh                           start ALL (relay + feishu + Chrome + cdp + pdf check), detached with nohup
#   bash up.sh -nopdf -nowebai           skip components (prefix -no + name); combine freely
#   bash up.sh --dry-run                 print the plan only
#   bash up.sh --status                  show services (relay / bridge / cdp / chrome)
#   bash up.sh --api                     start relay (OpenRouter/GLM + egress proxy)
#   bash up.sh --web                     ensure Chrome (reuse if running), list visible tabs
#   bash up.sh --phone [--local]         start Feishu bridge
#   bash up.sh --stop | stop             stop everything (your Chrome stays)
#   bash up.sh --restart | restart       stop then start again
#   bash up.sh --status | status         show what is up
#   bash up.sh <cmd> [args]              pass-through: ask | ask-all | debate | fanout | sites | runs | vault | notify
#   bash up.sh ask --site yuanbao --message "q"            ask one web AI (new chat in same tab)
#   bash up.sh ask --site kimi --same-chat --message "q"   follow up in same conversation
#   bash up.sh debate --sites yuanbao,kimi --message "q" --rounds 2 --judge kimi
#   bash up.sh debate --sites a,b --roles "a=researcher,b=code-reviewer" --message "q"
#   bash up.sh fanout --message "q"      ask ALL free OpenRouter models (streaming)
# ---- /english help ----
# up.sh —— 起 pi 之前跑这个（最短入口）
#
#   bash up.sh              # 起全套（默认全加载 ✓）：relay + 飞书桥 + Chrome + cdp daemon + PDF 自检
#   bash up.sh -nopdf -nowebai   # 不想起哪个就 -no<名字>（pdf / webai / chrome / relay / feishu）
#   bash up.sh --dry-run    # 只看计划，不起任何东西
#   bash up.sh --status     # 只看状态
#   bash up.sh --stop       # 全停
#   bash up.sh ask ...      # 短命令透传（见 ./up.sh help）
#
# 具体实现在 agent-up.sh（同一目录），本文件只是短名字的包装。
# 唯一入口：up.sh（起）/ up.sh --stop（停）/ up.sh --status / up.sh --restart
# 也可以不带横线： up.sh stop | status | restart | start
case "${1:-}" in
  start)   shift; set -- --all "$@" ;;
  stop)    shift; set -- --stop "$@" ;;
  status)  shift; set -- --status "$@" ;;
  restart) shift; set -- --restart "$@" ;;
esac
D="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# up.sh 可在库根（skills/）或 pi 根（上一级）：agent-up.sh 跟着走
if [ -f "$D/agent-up.sh" ]; then exec bash "$D/agent-up.sh" "$@"
elif [ -f "$D/skills/agent-up.sh" ]; then exec bash "$D/skills/agent-up.sh" "$@"
else echo "找不到 agent-up.sh（up.sh 应与它在同目录，或在 pi 根/skills 组合下）" >&2; exit 1; fi
