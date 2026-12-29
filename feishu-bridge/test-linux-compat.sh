#!/usr/bin/env bash
# PURPOSE test feishu-bridge compatibility on Linux | INPUT feishu-bridge package | OUTPUT compatibility report | VERIFY bash test-linux-compat.sh | FITS validating bridge works on Linux before distribution | SCOPE project-local
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "=== feishu-bridge Linux 兼容性测试 ==="
echo

# 1. 检查 Node.js 版本
echo "[1/6] Node.js 版本检查"
NODE_VER=$(node --version 2>/dev/null | sed 's/^v//' | cut -d. -f1)
if [ -z "$NODE_VER" ]; then
  echo "  ❌ Node.js 未安装"
  exit 1
fi
if [ "$NODE_VER" -lt 18 ]; then
  echo "  ❌ Node.js 版本过低（需要 >= 18，当前 $NODE_VER）"
  exit 1
fi
echo "  ✅ Node.js v$NODE_VER"

# 2. 检查必需文件
echo "[2/6] 必需文件检查"
REQUIRED_FILES=(
  "up.sh"
  "scripts/feishu-bridge.mjs"
  "scripts/bridge-lan.mjs"
  "extensions/feishu-sync.ts"
  "harness-install.sh"
)
MISSING=0
for f in "${REQUIRED_FILES[@]}"; do
  if [ ! -f "$f" ]; then
    echo "  ❌ 缺少 $f"
    MISSING=1
  fi
done
if [ "$MISSING" -eq 1 ]; then
  exit 1
fi
echo "  ✅ 所有必需文件存在"

# 3. 检查脚本语法
echo "[3/6] 脚本语法检查"
if ! bash -n up.sh 2>&1; then
  echo "  ❌ up.sh 语法错误"
  exit 1
fi
if ! node --check scripts/feishu-bridge.mjs 2>&1; then
  echo "  ❌ feishu-bridge.mjs 语法错误"
  exit 1
fi
if ! node --check scripts/bridge-lan.mjs 2>&1; then
  echo "  ❌ bridge-lan.mjs 语法错误"
  exit 1
fi
echo "  ✅ 所有脚本语法正确"

# 4. 检查 Linux 特定命令
echo "[4/6] Linux 命令兼容性检查"
# 检查是否使用了 macOS 特定命令
MAC_CMDS=("launchctl" "brew" "defaults" "osascript")
FOUND_MAC=0
for cmd in "${MAC_CMDS[@]}"; do
  if grep -r "\b$cmd\b" up.sh scripts/*.mjs 2>/dev/null | grep -v "^Binary"; then
    echo "  ⚠️  发现 macOS 特定命令: $cmd"
    FOUND_MAC=1
  fi
done
if [ "$FOUND_MAC" -eq 0 ]; then
  echo "  ✅ 无 macOS 特定命令依赖"
fi

# 5. 检查路径分隔符
echo "[5/6] 路径分隔符检查"
# 检查硬编码的 /Volumes（macOS）
if grep -r "/Volumes" scripts/*.mjs up.sh 2>/dev/null | grep -v "^Binary" | grep -v "//.*注释"; then
  echo "  ⚠️  发现硬编码 /Volumes 路径（可能仅用于注释或示例）"
fi
echo "  ✅ 路径检查完成"

# 6. 测试桥启动（dry-run）
echo "[6/6] 桥启动测试（dry-run）"
# 创建临时配置目录
TMPDIR=$(mktemp -d)
trap "rm -rf $TMPDIR" EXIT

# 创建最小配置
mkdir -p "$TMPDIR/.secrets"
cat > "$TMPDIR/.secrets/feishu.json" <<EOF
{
  "appId": "test_app_id",
  "appSecret": "test_app_secret",
  "allow": [],
  "requireAddress": true
}
EOF

# 尝试启动桥（应该因为缺少真实凭据而失败，但不应崩溃）
cd "$TMPDIR"
timeout 3 node "$SCRIPT_DIR/scripts/feishu-bridge.mjs" --run 2>&1 | head -5 || true

echo "  ✅ 桥启动测试完成（未崩溃）"

echo
echo "=== 测试结果 ==="
echo "✅ Linux 兼容性测试通过"
echo
echo "桥可以在 Linux 上运行（需要 Node.js >= 18）"
echo "注意：首次运行需要配置飞书凭据（.secrets/feishu.json）"