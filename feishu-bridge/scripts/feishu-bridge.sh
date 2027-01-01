#!/usr/bin/env bash
# 飞书遥控 pi —— 启停外壳（约定与 relay.sh 一致）
#
# usage:
#   feishu-bridge.sh --setup     安装官方 SDK（node_modules 不进存档）
#   feishu-bridge.sh --login     扫码新建应用（已有应用可跳过，直接改 .secrets/feishu.json）
#   feishu-bridge.sh --start     后台常驻
#   feishu-bridge.sh --stop
#   feishu-bridge.sh --ps        看桥相关进程（自己 ps ax 的替代品）
#   feishu-bridge.sh --restart
#   feishu-bridge.sh --status
#   feishu-bridge.sh --log       tail 日志
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SECRETS="$HERE/../.secrets"
# ★ 2026-12-31: 本机环境扩展（.secrets/env.sh 不入仓/不分发；例 PI_FEISHU_IMAGE_DIR 共享图片目录）
if [ -f "$SECRETS/env.sh" ]; then . "$SECRETS/env.sh"; fi
DEPS="$HERE/im-bridge-deps"
LOG_FILE="$SECRETS/im-bridge.log"
PORT_NOTE="无端口（WS 长连接，出站）"

say() { echo "$*"; }

# ---- 卡住时怎么定位（2026-12-04 用户反馈 --stop/--start 都会"卡住"）----
# FB_TRACE=1 → 每步打时间戳到 stderr；所有外部命令都走 _bounded（默认 120s，超时就杀）
TRACE_ON="${FB_TRACE:-0}"
_trace() { [ "$TRACE_ON" = "1" ] && echo "[trace $(date +%H:%M:%S)] $*" >&2; return 0; }

# 没有 GNU timeout 的机器（macOS 默认没有）用 perl 兜底
_bounded() {
  local secs="$1"; shift
  _trace "run(${secs}s): $*"
  if command -v timeout >/dev/null 2>&1; then
    timeout "$secs" "$@"; return $?
  elif command -v gtimeout >/dev/null 2>&1; then
    gtimeout "$secs" "$@"; return $?
  elif command -v perl >/dev/null 2>&1; then
    perl -e 'alarm shift; exec @ARGV' "$secs" "$@"; return $?
  else
    "$@"; return $?
  fi
}
die() { echo "error: $*" >&2; exit 1; }


# 现场抓进程（不再用 pid 文件 —— 只允许一个副本，pgrep 就够；pid 2>/dev/null 文件丢了就没法杀，踩过）
BRIDGE_PATTERN='feishu-bridge[.]mjs'
# 抓桥进程：**两级**
#   快路径（默认）：pidfile + 心跳 —— 纯文件操作，毫秒级 ✓
#   深探测（只在 --ps / stop 兜底时）：lsof 端口 + pgrep argv 扫描，每个都限 3s ✓
# 为什么这么拆（2026-12-04 实测）：一台机器上 lsof/pgrep/ps 各要 2-4s，do_stop 里反复问 → 33 秒才结束 ✗
SAFE_PGREP_TIMEOUT="${SAFE_PGREP_TIMEOUT:-3}"

_my_pgid() { _bounded 2 ps -o pgid= -p $$ 2>/dev/null | tr -d ' '; }

_port_pids() { # 谁在听某个 TCP 端口：lsof → ss → netstat（Windows/Git Bash 也有 netstat ✓）
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -nP -tiTCP:"$port" -sTCP:LISTEN 2>/dev/null && return 0
  fi
  if command -v ss >/dev/null 2>&1; then
    ss -ltnp 2>/dev/null | grep -E "[:.]$port\b" | sed -n 's/.*pid=\([0-9]\+\).*/\1/p' && return 0
  fi
  if command -v netstat >/dev/null 2>&1; then
    # Windows: TCP  0.0.0.0:8799  0.0.0.0:0  LISTENING  1234
    netstat -ano 2>/dev/null | grep -E "[:.]$port[[:space:]].*LISTENING" | awk '{print $NF}' && return 0
  fi
  return 0
}

bridge_pids_fast() { # 毫秒级
  local fpid
  if [ -f "$SECRETS/im-bridge.pid" ]; then
    fpid="$(cat "$SECRETS/im-bridge.pid" 2>/dev/null || true)"
    if [ -n "$fpid" ] && kill -0 "$fpid" 2>/dev/null; then printf '%s\n' "$fpid"; fi
  fi
  # 端口兜底（lsof 缺失的环境也能找到桥的 node 进程）
  _port_pids 8799 2>/dev/null || true
}

bridge_pids_deep() { # 秒级：端口占用 + argv 扫描（排除自己/父进程/同进程组）
  local p mypg exclude=" $$ $PPID "
  mypg="$(_my_pgid)"
  if command -v lsof >/dev/null 2>&1; then
    _bounded 3 lsof -nP -tiTCP:8799 -sTCP:LISTEN 2>/dev/null || true
  fi
  command -v pgrep >/dev/null 2>&1 || return 0
  for p in $(_bounded 3 pgrep -f "$BRIDGE_PATTERN" 2>/dev/null || true); do
    case "$exclude" in *" $p "*) continue ;; esac
    # 二次确认 cmdline 真的是桥（不是 pgrep 自己）
    if command -v ps >/dev/null 2>&1; then
      _bounded 2 ps -p "$p" -o command= 2>/dev/null | grep -q "feishu-bridge[.]mjs" || continue
      if [ -n "$mypg" ]; then
        local ppg; ppg="$(_bounded 2 ps -o pgid= -p "$p" 2>/dev/null | tr -d ' ')"
        [ -n "$ppg" ] && [ "$ppg" = "$mypg" ] && continue   # 同进程组：别碰（会把终端带走）
      fi
    fi
    printf '%s\n' "$p"
  done
}

bridge_pids() { # 默认只走快路径（do_stop / is_running 用）
  bridge_pids_fast
}

bridge_pids_all() { # 快 + 深（--ps / stop 兜底用）
  { bridge_pids_fast; bridge_pids_deep; } | sort -u
}

supervisor_pids() {
  local p
  for p in $(bridge_pids_all | sort -u); do
    if command -v ps >/dev/null 2>&1 && _bounded 2 ps -p "$p" -o command= 2>/dev/null | grep -q "while :; do node"; then
      printf '%s\n' "$p"
    fi
  done
}

# 停干净：先杀 supervisor（否则 5 秒后它把 node 拉回来 ✗），再用 kill -0 验证（不再全量探测 → 快）
kill_all_bridges() {
  local all sup rest alive round=0 p
  all="$(bridge_pids_all | sort -u | tr '\n' ' ')"   # 整个停止过程只做一次深探测
  if [ -z "${all// /}" ]; then return 0; fi
  say "  找到进程：$all"
  sup="$(supervisor_pids | tr '\n' ' ')"
  if [ -n "${sup// /}" ]; then
    say "  先停 supervisor:$sup"
    # shellcheck disable=SC2086
    kill -TERM $sup 2>/dev/null || true
    sleep 0.5
  fi
  while [ "$round" -lt 3 ]; do
    round=$((round + 1))
    rest=""
    for p in $all; do kill -0 "$p" 2>/dev/null && rest="$rest $p"; done
    [ -z "${rest// /}" ] && return 0
    # shellcheck disable=SC2086
    kill -TERM $rest 2>/dev/null || true
    sleep 0.5
    alive=""
    for p in $rest; do kill -0 "$p" 2>/dev/null && alive="$alive $p"; done
    [ -z "${alive// /}" ] && return 0
    # shellcheck disable=SC2086
    kill -9 $alive 2>/dev/null || true
    sleep 0.5
    alive=""
    for p in $rest; do kill -0 "$p" 2>/dev/null && alive="$alive $p"; done
    [ -z "${alive// /}" ] && return 0
    say "  第 ${round} 轮后仍在:$alive"
  done
  rm -f "$SECRETS/im-bridge.pid" 2>/dev/null || true
  return 1
}

do_ps() {
  say "桥相关进程（快路径 + 深探测；已排除自己和父进程 ✓）:"
  local pids; pids="$(bridge_pids_all | tr '\n' ' ')"
  if [ -z "${pids// /}" ]; then say "  （没有）"; else
    for p in $pids; do
      if command -v ps >/dev/null 2>&1; then
        _bounded 2 ps -p "$p" -o pid=,ppid=,etime=,command= 2>/dev/null | cut -c1-160 | sed 's/^/  /'
      else
        say "  pid $p"
      fi
    done
  fi
  if command -v lsof >/dev/null 2>&1; then
    say "8799 端口占用：$(_bounded 3 lsof -nP -iTCP:8799 -sTCP:LISTEN 2>/dev/null | tail -n +2 | tr -s ' ' | cut -d' ' -f2 | tr '\n' ' ')"
  fi
}

is_running() {
  # 心跳优先（进程活着就有心跳，30s 一次）；其次 pidfile；都不做深探测（快 ✓）
  local hb="$SECRETS/im-bridge.heartbeat"
  if [ -f "$hb" ]; then
    local now age
    now=$(date +%s); age=$(( now - $(stat -f %m "$hb" 2>/dev/null || echo 0) ))
    [ "$age" -ge 0 ] && [ "$age" -lt 120 ] && return 0
  fi
  [ -n "$(bridge_pids_fast)" ]
}

do_setup() {
  # 依赖不再放进 skill：首次使用时会自动下载到用户缓存目录（能下载的不保存）
  command -v node >/dev/null 2>&1 || die "需要 node"
  _trace "ensure-deps 开始（要联网装飞书 SDK，最多等 180s）"
  _bounded 180 node "$HERE/feishu-bridge.mjs" --ensure-deps || die "依赖下载失败/超时（网络慢就先手动跑：node $HERE/feishu-bridge.mjs --ensure-deps）"
  _trace "ensure-deps 完成"
}

do_login() {
  [ -d "$DEPS/node_modules/@larksuiteoapi/node-sdk" ] || die "先 --setup"
  node "$HERE/feishu-bridge.mjs" --login
}

do_start() {
  _trace "do_start 开始"
  [ -s "$SECRETS/feishu.json" ] || die "缺凭据，先 --login"
  _trace "凭据就位"
  if is_running; then
    say "已经在运行（$(( $(bridge_pids | wc -l | tr -d ' ') )) 个进程；要换代码用 --restart）"
    return 0
  fi
  # 清场：杀**所有** feishu-bridge.mjs 相关进程（含 supervisor！只杀 node 的话 supervisor 会把它再拉起来 ✗）
  if [ -n "$(bridge_pids)" ]; then
    say "发现残留 bot（含 supervisor）→ 先清场，避免多个实例抢同一条长连接"
    kill_all_bridges
  fi
  # 用 supervisor 循环启动：node 无论为何退出，5 秒后自动重启，并把退出码/时间写进日志。
  # 关键：用 python3 start_new_session 真正脱离会话/进程组 —— 否则终端一关，supervisor 和 node 会被一起杀掉（踩过）
  local loop='while :; do node "$0" --run; code=$?; echo "[supervisor] bridge 退出 code=$code at $(date +%T)，5 秒后重启"; sleep 5; done'
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$HERE/feishu-bridge.mjs" "$LOG_FILE" "$loop" <<'PYX'
import subprocess, sys, os
script, logfile, loop = sys.argv[1], sys.argv[2], sys.argv[3]
pidfile = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(script))), '.secrets', 'im-bridge.pid')
log = open(logfile, "a")
env = dict(os.environ, IM_BRIDGE_SUPERVISED="1", PATH="/opt/homebrew/bin:/usr/local/bin:" + os.environ.get("PATH", ""))
pid = subprocess.Popen(["/bin/bash", "-c", loop, script],
                     stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                     start_new_session=True, env=env).pid
try:
    with open(pidfile, 'w') as f:
        f.write(str(pid))
except Exception:
    pass
PYX
  else
    nohup env IM_BRIDGE_SUPERVISED=1 bash -c "$loop" "$HERE/feishu-bridge.mjs" >>"$LOG_FILE" 2>&1 &
    echo $! > "$SECRETS/im-bridge.pid"
  fi
  _trace "supervisor 已启动，等 2s 看心跳"
  sleep 2
  _trace "检查是否真的起来了"
  if is_running; then
    say "飞书桥已后台启动（现场抓到 $(( $(bridge_pids | wc -l | tr -d ' ') )) 个进程：正常 = 1 supervisor + 1 node）  $PORT_NOTE"
    say "日志: $LOG_FILE   手机上给机器人发 /ping 试试"
  else
    say "启动失败，看日志: $LOG_FILE"
    if [ -n "${PI_SEATBELT_PROFILE:-}" ] || [ -n "${PI_CODING_AGENT:-}" ]; then
      say "  ⚠️ 这是在 pi 的沙箱里：读不到 ~/.cache、也没有外网 → 桥起不来是必然的"
      say "     请在你自己的 Terminal 里跑： bash ${HERE}/feishu-bridge.sh --start"
    fi
    die "启动失败"
  fi
}

do_stop() {
  # 第一行立刻出，别让用户以为卡死（探测慢的时候最容易被误会 ✗）
  say "停止飞书桥…"
  _trace "do_stop 开始（is_running…）"
  if is_running; then say "  状态：运行中（含 supervisor）"; else say "  状态：未在运行（仍会清场）"; fi
  _trace "进入 kill_all_bridges"
  local rc=0
  kill_all_bridges || rc=1
  rm -f "$SECRETS/im-bridge.heartbeat" 2>/dev/null || true
  sleep 0.5
  local code
  code="$(curl -s -o /dev/null -m 2 -w '%{http_code}' http://127.0.0.1:8799/health 2>/dev/null || echo 000)"
  if [ "$code" = "200" ]; then
    say "⚠️ 8799 端口仍有应答（kill 不掉：可能不是当前用户起的）"
    say "   手工确认：lsof -nP -iTCP:8799 -sTCP:LISTEN   → kill <PID>"
    return 1
  fi
  local left; left="$(bridge_pids | tr '\n' ' ')"
  if [ -z "${left// /}" ] && [ "$rc" = "0" ]; then
    say "已停干净（HTTP 8799 无应答，进程也没了）"
  elif [ -z "${left// /}" ]; then
    say "HTTP 8799 已无应答；进程表查不了（pgrep/lsof 被禁）→ 无法 100% 确认"
    say "  复核命令：lsof -nP -iTCP:8799 -sTCP:LISTEN"
  else
    say "已停止，但仍有残留 pid：${left}"
    return 1
  fi
}

do_status() {
  # 先问 HTTP（最硬的事实）：桥自己会答 /health，里面有 agents 数
  local H
  H="$(curl -s -m 2 http://127.0.0.1:8799/health 2>/dev/null)"
  if [ -n "$H" ]; then
    say "运行中（HTTP 探针 http://127.0.0.1:8799/health 应答 ✓）"
    say "  $H"
    if echo "$H" | grep -q '"agents":0'; then
      say "  ⚠️ agents=0：桥活着但**没有任何 pi 会话注册** → 手机发的消息送不进会话"
      say "     本机注册一条：curl -X POST http://127.0.0.1:8799/register -d '{\"workspace\":\"<工作区名>\",\"injectUrl\":\"http://127.0.0.1:8899/inject\"}'"
    fi
    return 0
  fi
  if is_running; then
    say "运行中（现场抓的进程：）"
    if command -v pgrep >/dev/null 2>&1; then
      pgrep -fl "$BRIDGE_PATTERN" 2>/dev/null | sed 's/^/    /'
      say "    ↑ 正常就是 2 行：1 个 supervisor（bash -c while…）+ 1 个 node"
    else
      say "    （本环境 pgrep 不可用，只能靠心跳判断）"
    fi
  else
    say "未运行"
  fi
  say "凭据: $SECRETS/feishu.json $( [ -s "$SECRETS/feishu.json" ] && echo '已就位' || echo '缺失' )"
  local cache="${IM_BRIDGE_DEPS:-$HOME/.cache/feishu-bridge/deps}"
  say "依赖缓存: $cache $( [ -d "$cache/node_modules/@larksuiteoapi/node-sdk" ] && echo '（已下载）' || echo '（首次启动会自动下载）' )"
}

# ⚠️ 别把 $(...) 写在 _trace 的实参里：bash 会**先展开**再调用函数，
#    于是即使 TRACE 关着也会跑 ps/pgrep → 真机上表现为"第一行要等好几秒"（2026-12-04 ✗）
if [ "${TRACE_ON:-0}" = "1" ]; then
  _trace "脚本启动 args=$*（pid=$$ pgid=$(_my_pgid 2>/dev/null)）"
fi

case "${1:---status}" in
  --setup) do_setup ;;
  --login) do_login ;;
  --start) do_start ;;
  --stop) do_stop ;;
  --ps) do_ps ;;
  --selftest)
    say "文件: $0"
    if command -v shasum >/dev/null 2>&1; then say "sha1: $(shasum "$0" | cut -d' ' -f1)"; fi
    say "行数: $(wc -l < "$0" | tr -d ' ')"
    say "bash: $(bash --version 2>/dev/null | head -1)"
    bash -n "$0" && say "语法: OK" || say "语法: 有错 ✗"
    _trace "selftest 结束"
    ;;
  --trace) FB_TRACE=1; TRACE_ON=1; do_status ;;
  --restart) do_stop; do_start ;;
  --status) do_status ;;
  --log) tail -n 40 -f "$LOG_FILE" ;;
  *) sed -n '2,12p' "$0"; exit 1 ;;
esac
