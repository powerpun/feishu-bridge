#!/usr/bin/env bash
# 同步修复到 MAC 并重启桥
# 用法: ./sync-to-mac.sh <用户名>

set -euo pipefail

MAC_USER="${1:-}"
MAC_IP="${MAC_IP:-}"

if [ -z "$MAC_USER" ] || [ -z "$MAC_IP" ]; then
  echo "用法: MAC_IP=<桥所在机器IP> $0 <用户名>"
  echo "例如: MAC_IP=192.168.x.x $0 <user>"
  exit 1
fi

echo "=== 同步修复到 MAC ($MAC_USER@$MAC_IP) ==="

# 1. 测试连接
echo "1. 测试 SSH 连接..."
if ! ssh -o ConnectTimeout=5 -o BatchMode=yes "$MAC_USER@$MAC_IP" "echo '✓ 连接成功'" 2>/dev/null; then
  echo "❌ SSH 连接失败"
  echo ""
  echo "可能原因:"
  echo "  1. 用户名错误"
  echo "  2. SSH 密钥未添加到 MAC"
  echo "  3. MAC 防火墙阻止"
  echo ""
  echo "解决方案:"
  echo "  ssh-copy-id $MAC_USER@$MAC_IP"
  exit 1
fi

# 2. 查找 MAC 上的 feishu-bridge 目录
echo "2. 查找 MAC 上的 feishu-bridge 目录..."
MAC_SKILL_DIR=$(ssh "$MAC_USER@$MAC_IP" "find ~ -name 'feishu-bridge' -type d 2>/dev/null | grep -v '.Trash' | head -1")

if [ -z "$MAC_SKILL_DIR" ]; then
  echo "❌ 在 MAC 上找不到 feishu-bridge 目录"
  exit 1
fi

echo "✓ 找到: $MAC_SKILL_DIR"

# 3. 备份 MAC 桥代码
echo "3. 备份 MAC 桥代码..."
ssh "$MAC_USER@$MAC_IP" "cd '$MAC_SKILL_DIR' && \
  cp scripts/bridge-lan.mjs scripts/bridge-lan.mjs.bak-20261227 && \
  cp scripts/feishu-bridge.mjs scripts/feishu-bridge.mjs.bak-20261227 && \
  echo '✓ 备份完成'"

# 4. 复制修复后的文件
echo "4. 复制修复后的文件..."
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
scp "$SCRIPT_DIR/scripts/bridge-lan.mjs" \
    "$SCRIPT_DIR/scripts/feishu-bridge.mjs" \
    "$MAC_USER@$MAC_IP:$MAC_SKILL_DIR/scripts/"
echo "✓ 文件已复制"

# 5. 重启桥
echo "5. 重启 MAC 桥..."
ssh "$MAC_USER@$MAC_IP" "cd '$MAC_SKILL_DIR' && bash up.sh --restart" &
SSH_PID=$!

# 等待重启完成
sleep 5
kill $SSH_PID 2>/dev/null || true

# 6. 验证桥已重启
echo "6. 验证桥健康..."
sleep 2
if curl -s --max-time 5 "http://$MAC_IP:8799/health" | grep -q '"status":"ok"'; then
  echo "✓ 桥健康检查通过"
else
  echo "⚠️ 桥健康检查失败，请手动检查"
fi

# 7. 验证修复已植入
echo "7. 验证修复已植入..."
ssh "$MAC_USER@$MAC_IP" "cd '$MAC_SKILL_DIR' && \
  grep -q 'requireAuth' scripts/bridge-lan.mjs && echo '✓ BUG-03: 桥鉴权已植入' && \
  grep -q 'onAck' scripts/feishu-bridge.mjs && echo '✓ BUG-06: ACK 机制已植入'"

echo ""
echo "=== 同步完成 ==="
echo ""
echo "下一步:"
echo "  1. 在本机 pi 会话里执行 /reload 加载扩展修复"
echo "  2. 运行 selftest 验证: bash $SCRIPT_DIR/tools/selftest.sh"
echo "  3. 测试手机发消息验证端到端"
