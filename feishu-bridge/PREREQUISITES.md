# feishu-bridge 前提条件

## 1. 运行时依赖

### 1.1 Node.js

**运行时最低版本：Node.js 18.0.0**

原因：
- 代码使用内置 `fetch` API（Node.js 18+ 内置，16.x 需要实验性标志）
- 代码使用 `AbortSignal.timeout()`（Node.js 17.3+ 引入）

**开发与测试环境：Node.js 22+**

隔离测试使用 `node --experimental-strip-types` 运行 TypeScript 扩展，这是 Node 22+ 的能力。
运行时（桥 + client 核心代码）仅需 Node 18，但开发/测试需要 22+。

检查版本：
```bash
node --version
# 运行时: v18.x.x 或更高
# 开发/测试: v22.x.x 或更高
```

如果版本过低，升级 Node.js：
- macOS: `brew upgrade node` 或 `nvm install 22`
- Linux: `nvm install 22` 或包管理器
- Windows: 从 https://nodejs.org/ 下载 LTS 版本

**扩展宿主（pi）要求**：
- pi 本身对 Node.js 版本无特殊要求（跟随系统 Node）
- 但 `feishu-sync.ts` 扩展需要 `--experimental-strip-types` 支持 → 建议 pi 运行在 Node 22+

### 1.2 Python 3（仅 harness-install.sh 需要）

**用途**：`harness-install.sh` 使用 Python 3 修改 `~/.pi/agent/settings.json`（解析 JSON、备份原文件、原子写入）。

**检查**：
```bash
python3 --version
# 期望: Python 3.6+
```

**安装**：
- macOS: `brew install python3` 或系统自带（macOS 12.3+ 预装）
- Linux: `sudo apt install python3` / `sudo yum install python3`
- Windows: 从 https://www.python.org/downloads/ 下载，确保加入 PATH

> ⚠️ **注意**：Python 3 仅 client 侧安装脚本需要。桥（server）不需要 Python。
> 如果不想安装 Python，可以手动编辑 `~/.pi/agent/settings.json` 的 `extensions` 字段，
> 把 `<skills库>/feishu-bridge/extensions` 加进去（效果等同 `--install`）。

## 2. 飞书开放平台账号

桥需要连接飞书开放平台，需要：

### 2.1 创建飞书应用

1. 访问 [飞书开放平台](https://open.feishu.cn/)
2. 登录你的飞书账号
3. 创建「企业自建应用」
4. 记录 `App ID` 和 `App Secret`

### 2.2 配置应用权限

`node scripts/feishu-bridge.mjs --login` 扫码时已预填机器人能力、权限与事件；若手动建应用，在飞书开放平台的应用配置页面确认：

1. **权限管理** → 添加以下权限：
   - `im:message`（获取与发送单聊、群组消息）
   - `im:message:send_as_bot`（以机器人身份发消息）

2. **事件与回调** → 订阅方式选「**使用长连接接收事件**」，添加事件 `im.message.receive_v1`（接收消息）。桥走长连接，**不需要公网回调地址**。

3. **机器人** → 启用机器人能力

4. **创建版本并发布**：权限、事件或订阅方式改过之后必须发布版本才生效。

### 2.3 使用 --login 命令

桥提供了 `--login` 命令简化配置：

```bash
cd <feishu-bridge 目录>
node scripts/feishu-bridge.mjs --login
```

这会：
1. 生成一个二维码
2. 用飞书扫码授权
3. 自动创建应用并保存 appId/appSecret 到 `.secrets/feishu.json`

> `--login` 代设不了「使用长连接接收事件」和「创建版本并发布」，这两步需在开发者后台手工完成；详见根 README 的「飞书应用与 appSecret」。

### 2.4 手动配置（可选）

如果不用 `--login`，手动创建 `.secrets/feishu.json`：

```json
{
  "appId": "cli_xxxxxxxxxxxxx",
  "appSecret": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  "allow": [],
  "requireAddress": true
}
```

字段说明：
- `appId`: 飞书应用的 App ID
- `appSecret`: 飞书应用的 App Secret
- `allow`: 白名单用户的 open_id 数组（空数组 = 允许所有人）
- `requireAddress`: 是否要求消息必须指定工作区（默认 true，省 token）

## 3. 局域网环境

桥和 client 需要在同一局域网：

- 桥监听 UDP 8798（发现服务）和 TCP 8799（HTTP API）
- Client 通过 UDP 发现桥，或通过 `PI_BRIDGE_URL` 环境变量指定桥地址
- 确保防火墙允许这些端口

## 4. 平台兼容性

### 4.1 桥（Server）

| 平台 | 状态 | 备注 |
|---|---|---|
| macOS | ✅ 已验证 | 需要「本地网络」权限（系统设置 → 隐私与安全性） |
| Linux | ✅ 已验证 | 标准 Node.js，无平台依赖；通过 Linux 兼容性测试（test-linux-compat.sh） |
| Windows | ⚠️ 未测试 | 可能有兼容性问题（`sh` 命令、路径分隔符），建议先小规模测试 |

### 4.2 Client

| 平台 | 状态 | 备注 |
|---|---|---|
| macOS | ✅ 已验证 | - |
| Linux | ✅ 已验证 | 隔离测试通过 |
| Windows | ⚠️ 理论兼容 | 路径分隔符已审计，建议实测 |

## 5. 网络要求

- 桥需要访问飞书开放平台 API（出站 HTTPS）
- Client 需要访问桥的 HTTP API（局域网内）
- 不需要公网 IP 或端口映射（桥主动连飞书，client 主动连桥）

## 6. 常见问题

### Q: 没有飞书开放平台账号怎么办？

A: 注册一个飞书账号（免费），然后访问 https://open.feishu.cn/ 创建应用。

### Q: Node.js 版本太低怎么办？

A: 使用 nvm 安装 Node.js 18：
```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.0/install.sh | bash
nvm install 18
nvm use 18
```

### Q: Windows 上能跑桥吗？

A: 理论上可以（Node.js 跨平台），但未充分测试。已知问题：
- `PI_BIN` 检测用了 `sh` 命令，Windows 上会失败（但有兜底）
- 路径分隔符可能需要调整

建议在 Linux/macOS 上跑桥，Windows 上只跑 client。

### Q: 桥和 client 不在同一局域网怎么办？

A: 当前架构要求同一局域网。如需跨网络：
- 使用 VPN（如 WireGuard、Tailscale）
- 或修改桥的绑定地址 + 配置防火墙（不推荐，安全风险）