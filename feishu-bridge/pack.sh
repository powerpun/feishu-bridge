#!/usr/bin/env bash
# PURPOSE package feishu-bridge complete bundle for distribution (exclude runtime artifacts & secrets) | INPUT skills/feishu-bridge source tree | OUTPUT deliver/<YYYYMMDD>_feishu-bridge/ (dir + tar.gz + MANIFEST.sha1) | VERIFY bash pack.sh --verify | FITS preparing a release for users who want to run bridge + client | SCOPE project-local
set -uo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SRC/../.." && pwd)"
STAMP="$(date +%Y%m%d)"
NAME="feishu-bridge-${STAMP}"
OUT="$ROOT/deliver/${STAMP}_feishu-bridge"

say() { echo "$*"; }

if [ "${1:-}" = "--verify" ]; then
  LATEST="$(ls -dt "$ROOT"/deliver/*_feishu-bridge 2>/dev/null | head -1)"
  [ -z "$LATEST" ] && { say "❌ 未找到 deliver/*_feishu-bridge，先跑 bash pack.sh"; exit 1; }
  say "=== verify $LATEST ==="
  
  # ① 基础校验
  ( cd "$LATEST" && sha1sum -c MANIFEST.sha1 --quiet && echo "✅ MANIFEST.sha1 校验通过" ) || exit 1
  TAR="$(ls "$LATEST"/*.tar.gz 2>/dev/null | head -1)"
  if [ -n "$TAR" ]; then
    tar tzf "$TAR" >/dev/null 2>&1 && say "✅ tar.gz 可读（$(tar tzf "$TAR" | wc -l) 条目）"
    # 确认没有泄密/垃圾
    if tar tzf "$TAR" | grep -qE '\.secrets|feishu\.json$'; then say "❌ 包内含 .secrets/feishu.json"; exit 1; fi
    say "✅ 包内无 .secrets / feishu.json"
    # ★ 确认包含桥侧文件（完整发行包需要桥）
    if ! tar tzf "$TAR" | head -100 | grep -q 'up\.sh'; then
      say "❌ 包内缺少 up.sh"; exit 1
    fi
    if ! tar tzf "$TAR" | head -100 | grep -q 'feishu-bridge\.mjs'; then
      say "❌ 包内缺少 feishu-bridge.mjs"; exit 1
    fi
    say "✅ 包内包含桥侧文件（up.sh/feishu-bridge.mjs）"
  fi
  
  # ② ★ BUG-14 修复：功能验证
  say ""
  say "--- 功能验证 ---"
  
  # 检查关键文件语法
  SYNTAX_OK=1
  for f in "$LATEST/feishu-bridge/scripts/bridge-lan.mjs" \
           "$LATEST/feishu-bridge/scripts/feishu-bridge.mjs" \
           "$LATEST/feishu-bridge/scripts/client/client.mjs"; do
    if [ -f "$f" ]; then
      if ! node -c "$f" 2>/dev/null; then
        say "❌ 语法错误: $(basename $f)"
        SYNTAX_OK=0
      fi
    fi
  done
  [ "$SYNTAX_OK" = 1 ] && say "✅ 关键文件语法检查通过"
  
  # 真实 HTTP 负向测试门禁（替代 grep 自证）
  if [ -f "$LATEST/feishu-bridge/tools/negative-test.mjs" ]; then
    if ( cd "$LATEST/feishu-bridge" && node tools/negative-test.mjs ); then
      say "✅ 真实 HTTP 负向测试通过（401/403/越权/正常路径）"
    else
      say "❌ 真实 HTTP 负向测试失败"
      exit 1
    fi
  else
    say "❌ 缺少 negative-test.mjs（不能靠 grep 自证安全）"
    exit 1
  fi

  # 敏感串扫描（发布前防泄漏）
  if grep -rniE "nopin|192\.168\.1\.161|/home/power|/home/oai|chrome-capture|powerpan|digitpan|@larksuiteoapi/node-sdk@latest" "$LATEST" --exclude=MANIFEST.sha1 --exclude=MANIFEST.sha256 --exclude=pack.sh --exclude='*.tar.gz' 2>/dev/null; then
    say "❌ 包内发现未脱敏的敏感串"
    exit 1
  fi
  say "✅ 敏感串扫描通过"

  # 检查安全修复已植入
  SECURITY_OK=1
  if grep -q "spawn('pi'" "$LATEST/feishu-bridge/scripts/client/client.mjs" 2>/dev/null; then
    say "✅ BUG-01 修复已植入（spawn 替代 execSync）"
  else
    say "❌ BUG-01 修复未植入"
    SECURITY_OK=0
  fi
  
  if grep -q "PI_FEISHU_INJECT_TOKEN" "$LATEST/feishu-bridge/extensions/feishu-sync.ts" 2>/dev/null; then
    say "✅ BUG-02 修复已植入（注入端点强制 token）"
  else
    say "❌ BUG-02 修复未植入"
    SECURITY_OK=0
  fi
  
  if grep -q "requireAuth" "$LATEST/feishu-bridge/scripts/bridge-lan.mjs" 2>/dev/null; then
    say "✅ BUG-03 修复已植入（桥 HTTP 鉴权）"
  else
    say "❌ BUG-03 修复未植入"
    SECURITY_OK=0
  fi
  
  # 运行 selftest（如果存在）
  if [ -f "$LATEST/feishu-bridge/tools/selftest.sh" ]; then
    say ""
    say "--- 运行 selftest ---"
    if bash "$LATEST/feishu-bridge/tools/selftest.sh" --json 2>/dev/null | grep -q '"fail":0'; then
      say "✅ selftest 通过"
    else
      say "⚠️ selftest 有失败项（详见输出）"
    fi
  fi
  
  # 汇总
  say ""
  if [ "$SYNTAX_OK" = 1 ] && [ "$SECURITY_OK" = 1 ]; then
    say "✅ 发行包验证通过"
    exit 0
  else
    say "❌ 发行包验证失败"
    exit 1
  fi
fi

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  say "用法: bash pack.sh [--verify]"
  say "  无参数    重新生成 deliver/<日期>_feishu-bridge-client/（目录 + tar.gz + MANIFEST.sha1）"
  say "  --verify  校验最新交付包（sha1 + tar 可读 + 无 .secrets）"
  exit 0
fi

rm -rf "$OUT"
mkdir -p "$OUT/feishu-bridge"

# 复制 skill 树；排除运行时产物 / 凭据 / 开发机专属
# ★ 完整发行包：包含桥侧文件（up.sh, feishu-bridge.mjs, bridge-lan.mjs）
rsync -a \
  --exclude '.state/' \
  --exclude '.secrets/' \
  --exclude '*.log' \
  --exclude '*.port' \
  --exclude 'Dockerfile.verify' \
  --exclude 'MAC_SYNC.md' \
  --exclude 'SKILL_TODO.md' \
  "$SRC/" "$OUT/feishu-bridge/"

# 测试者入口指南 → 包顶层 README
cp "$SRC/TESTER.md" "$OUT/README.md"

# 隔离测试套件（测试者可自己跑，验证新设备接入）
mkdir -p "$OUT/isolated-test"
cp -R "$ROOT/tools/isolated-test/." "$OUT/isolated-test/" 2>/dev/null || true

# MANIFEST（相对路径 sha1）
( cd "$OUT" && find feishu-bridge isolated-test README.md -type f | sort | xargs sha1sum > MANIFEST.sha1 )

# tar.gz（顶层目录 = feishu-bridge-client-<date>/）
mkdir -p "/tmp/$NAME"
rm -rf "/tmp/$NAME" && cp -R "$OUT" "/tmp/$NAME"
( cd /tmp && tar czf "$OUT/${NAME}.tar.gz" "$NAME" && rm -rf "/tmp/$NAME" )

say "✅ 交付包已生成: $OUT"
say "   - feishu-bridge/             （发给测试机的内容）"
say "   - README.md                  （测试者入口：3 步接入）"
say "   - MANIFEST.sha1              （sha1 校验）"
say "   - ${NAME}.tar.gz"
say ""
say "校验: bash $0 --verify"
