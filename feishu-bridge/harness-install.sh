#!/usr/bin/env bash
# PURPOSE one-click harness onboarding: point settings.json extensions at skill dir (no cp) + dedupe duplicate copies + show status | INPUT none (run inside project dir) | OUTPUT ~/.pi/agent/settings.json extensions updated | VERIFY bash harness-install.sh --status | FITS new machine joining the feishu bridge (client side, zero manual config) | SCOPE project-local
# 用途 | harness 一键接入: settings.json extensions 指向 skill 扩展目录(免cp) + 清重复副本 | 验收 bash harness-install.sh --status
# 零手动: 桥地址自动发现 / 工作区=basename(cwd) / 扩展免cp(settings指向) / 凭据零(走桥代发)
# 边界: 桥(mac/up.sh)不动; 本脚本只管 client 侧
set -uo pipefail
SKILL_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SETTINGS="$HOME/.pi/agent/settings.json"
EXT_DIR="$SKILL_ROOT/extensions"

say() { echo "$*"; }
die() { echo "error: $*" >&2; exit 1; }

# ① settings.json 加 extensions 指向 skill 扩展目录（免 cp；skill 更新→扩展自动跟随）
# ★ 2026-12-25：必须清掉 ~/.pi/agent/extensions/feishu-sync.ts 副本 —— pi 会自动扫该目录，
#   与 settings.json 的 extensions 指向同一文件 → 扩展加载两次 → pi 把同名命令改名为
#   feishu-sync:1 / feishu-sync:2 → 打 /feishu-sync 找不到 → 掉进对话（踩过）
dedupe_extensions() {
  local dup="$HOME/.pi/agent/extensions/feishu-sync.ts"
  if [ -e "$dup" ]; then
    rm -f "$dup"
    say "⚠️ 清除重复副本 $dup（否则扩展加载两次，/feishu-sync 命令会被 pi 改名）"
  fi
}

ensure_settings() {
  [ -f "$SETTINGS" ] || die "找不到 $SETTINGS（pi 未初始化？）"
  dedupe_extensions
  # ★ BUG-04 修复：JSON 解析失败必须终止，不允许静默重置用户配置
  #   备份原文件 → 原子写入（临时文件 + mv）
  local backup="$SETTINGS.bak-$(date +%Y%m%d-%H%M%S)"
  cp "$SETTINGS" "$backup"
  python3 - "$SETTINGS" "$EXT_DIR" "$backup" <<'PY'
import json, sys, os, tempfile
sf, extdir, backup = sys.argv[1], sys.argv[2], sys.argv[3]

# ① 严格解析：失败必须终止，不能重置为空配置
try:
    with open(sf, 'r', encoding='utf-8') as f:
        cfg = json.load(f)
except json.JSONDecodeError as e:
    print(f"error: {sf} JSON 语法错误: {e}", file=sys.stderr)
    print(f"原文件已备份到 {backup}", file=sys.stderr)
    print("请手动修复 JSON 语法后重试", file=sys.stderr)
    sys.exit(1)
except Exception as e:
    print(f"error: 无法读取 {sf}: {e}", file=sys.stderr)
    print(f"原文件已备份到 {backup}", file=sys.stderr)
    sys.exit(1)

# ② 验证 extensions 是数组
exts = cfg.get("extensions", [])
if not isinstance(exts, list):
    print(f"error: extensions 字段不是数组: {type(exts)}", file=sys.stderr)
    print(f"原文件已备份到 {backup}", file=sys.stderr)
    sys.exit(1)

# ③ 如果需要修改，原子写入（临时文件 + mv）
if extdir not in exts:
    exts.append(extdir)
    cfg["extensions"] = exts
    
    # 写入临时文件
    tmp = sf + '.tmp'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(cfg, f, indent=2, ensure_ascii=False)
        # 原子替换
        os.replace(tmp, sf)
        print(f"settings.json extensions += {extdir}")
        print(f"原文件备份: {backup}")
    except Exception as e:
        print(f"error: 写入失败: {e}", file=sys.stderr)
        if os.path.exists(tmp):
            os.unlink(tmp)
        sys.exit(1)
else:
    print(f"settings.json 已含 {extdir}（跳过）")
    print(f"原文件备份: {backup}")
PY
}

# ② 移除 extensions 指向（卸载用）
remove_settings() {
  [ -f "$SETTINGS" ] || return 0
  # ★ BUG-04 修复：同样严格解析 + 备份 + 原子写入
  local backup="$SETTINGS.bak-$(date +%Y%m%d-%H%M%S)"
  cp "$SETTINGS" "$backup"
  python3 - "$SETTINGS" "$EXT_DIR" "$backup" <<'PY'
import json, sys, os
sf, extdir, backup = sys.argv[1], sys.argv[2], sys.argv[3]

try:
    with open(sf, 'r', encoding='utf-8') as f:
        cfg = json.load(f)
except json.JSONDecodeError as e:
    print(f"warn: {sf} JSON 语法错误，无法移除: {e}", file=sys.stderr)
    print(f"原文件已备份到 {backup}", file=sys.stderr)
    return
except Exception as e:
    print(f"warn: 无法读取 {sf}: {e}", file=sys.stderr)
    return

exts = cfg.get("extensions", [])
if not isinstance(exts, list):
    print(f"warn: extensions 字段不是数组，跳过", file=sys.stderr)
    return

new_exts = [e for e in exts if e != extdir]
cfg["extensions"] = new_exts

# 原子写入
tmp = sf + '.tmp'
try:
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(cfg, f, indent=2, ensure_ascii=False)
    os.replace(tmp, sf)
    print(f"settings.json extensions -= {extdir}")
    print(f"原文件备份: {backup}")
except Exception as e:
    print(f"error: 写入失败: {e}", file=sys.stderr)
    if os.path.exists(tmp):
        os.unlink(tmp)
PY
}

case "${1:-}" in
  --install)
    say "=== harness 一键接入 ==="
    ensure_settings
    say ""
    say "✅ 接入完成（工作区=$(basename "$PWD")）。下一步："
    say "  1. 在 pi 里敲 /reload（加载扩展，会自己开注入端点 8899）"
    say "  2. 验证: curl http://127.0.0.1:8899/health"
    say "  3. 手机飞书发 @$(basename "$PWD") 测试（或先 /feishu-sync alias 小红，手机发「小红测试」）"
    ;;
  --status)
    say "=== harness 状态 ==="
    echo "--- settings.json extensions:"
    python3 -c "import json; print(json.load(open('$SETTINGS')).get('extensions', []))" 2>/dev/null || echo "(读不到)"
    echo "--- 重复副本检查:"
    if [ -e "$HOME/.pi/agent/extensions/feishu-sync.ts" ]; then
      echo "⚠️ 存在重复副本 ~/.pi/agent/extensions/feishu-sync.ts → /feishu-sync 命令会被 pi 改名 (feishu-sync:1/2)；跑 --install 会自动清"
    else
      echo "✅ 无重复副本"
    fi
    echo "--- 注入端点:"
    curl -s --max-time 2 http://127.0.0.1:8899/health 2>/dev/null || echo "(8899 未起，pi 里 /reload 了吗？)"
    echo
    echo "--- 桥认的 agent:"
    BRIDGE_URL="${PI_BRIDGE_URL:-}"
    if [ -z "$BRIDGE_URL" ]; then
      BRIDGE_URL="$(cd "$SKILL_ROOT" && node -e "import('./scripts/client/config.mjs').then(async m=>{const r=await m.resolveBridge();console.log((r&&r.url)||'')}).catch(()=>console.log(''))" 2>/dev/null)"
    fi
    if [ -n "$BRIDGE_URL" ]; then
      curl -s --max-time 3 "$BRIDGE_URL/agents" 2>/dev/null | python3 -c "import json,sys; d=json.load(sys.stdin); [print(' ', a['workspace'], a['alias'], a['injectUrl'], 'fail='+str(a.get('fail',0))) for a in d.get('agents',[])]" 2>/dev/null || echo "(桥不可达: $BRIDGE_URL)"
    else
      echo "(未发现桥 — 设 PI_BRIDGE_URL=http://<桥>:8799)"
    fi
    ;;
  --uninstall)
    say "=== harness 卸载 ==="
    remove_settings
    bash "$SKILL_ROOT/scripts/client/install.sh" --stop 2>/dev/null || say "（端点未在跑）"
    say "✅ 已卸载（settings 移除 + 端点停止）"
    ;;
  --help|-h|*)
    say "用法: bash harness-install.sh <命令>"
    say "  --install    一键接入（settings 指向扩展目录 + 清重复副本）"
    say "  --status     看接入状态（settings/端点/桥）"
    say "  --uninstall  卸载（settings移除 + 端点停止）"
    say ""
    say "零手动: 桥地址自动发现 / 工作区=basename(cwd) / 扩展免cp / 凭据零"
    say "边界: 桥(mac/up.sh)不动, 本脚本只管 client 侧"
    ;;
esac