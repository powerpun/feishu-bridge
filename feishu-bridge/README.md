# feishu-bridge · Client 接入指南

> **状态：alpha / 自托管（2026-12-30 A.8）**。仅在个人局域网内、Win / macOS / Linux 上测试过，网桥部署在 Mac；**多账户场景未深入测试**。仅建议在可信局域网内自用；安全边界见第 8 节及仓库根 [SECURITY.md](../SECURITY.md)。

> 本文档讲**一台新机器怎么接进飞书桥**（client 侧）。
> 桥（server）已在 mac 跑着（`up.sh`，一个局域网只一个桥），client **不碰桥、不起桥、不配飞书凭据**。
> 配套：用法速查见 `SKILL.md`，Pi-to-Pi 协作见 `COLLAB.md`，本文是"接入操作手册"。

---

## 0. 前提条件

**环境要求**：
- Node.js >= 18.0.0（代码使用内置 `fetch` 和 `AbortSignal.timeout`）
- 局域网环境（桥和 client 在同一网段）
- 飞书开放平台账号（桥需要连接飞书 API）

**平台兼容性**：
- 桥（Server）：macOS ✅ / Linux ✅ / Windows ⚠️（未充分测试）
- Client：macOS ✅ / Linux ✅ / Windows ⚠️（理论兼容，建议实测）

详细说明见 `PREREQUISITES.md`。

---

## 1. 架构一句话

```
手机飞书 ⇄ mac桥(<bridge-ip>:8799, 唯一) ⇄ client机器(本机, 注入端点 8899) ⇄ pi 会话
                                    ↑
              跨机 push 失败时（如 macOS 本地网络权限 EHOSTUNREACH）
              → 桥入 pull 队列 → client 扩展自动 long-poll /pull 拉取 → 注入
```

- **桥（server）**：收集所有信息、连飞书、代发回执。**只在 mac 跑**（`up.sh`），client 不碰。
- **client**：跑 `feishu-sync` 扩展（pi 扩展），监听本机 8899，收桥推（或 pull）的消息 → **注入当前 pi 会话** → 回执经桥镜像回手机。
- **凭据**：飞书 appId/appSecret **只留桥（mac）**；client 一律走"中枢代发"，**不需要 feishu.json、不需要 npm 依赖**。
- **pull 兑底**：桥如果推不过来（跨机 EHOSTUNREACH），消息自动进 pull 队列，扩展后台长轮询自动拉取，用户无感。

---

## 1. 接入三步（新机器照抄）

### ① 一键接入（推荐，用 harness-install.sh）

```bash
bash <skills库>/feishu-bridge/harness-install.sh --install
```

它做两件事：
- 把 `<skills库>/feishu-bridge/extensions` 写进 `~/.pi/agent/settings.json` 的 `extensions` 字段（**免 cp**，skill 更新→扩展自动跟随）
- 清掉 `~/.pi/agent/extensions/feishu-sync.ts` 副本

> ⚠️ **绝对不要 cp 到 `~/.pi/agent/extensions/feishu-sync.ts`** —— pi 会自动扫该目录，
> 加上 settings.json 的 extensions 指向同一个文件 → 扩展**加载两次** → pi 把同名命令改名为
> `feishu-sync:1` / `feishu-sync:2` → 你敲 `/feishu-sync` 永远进对话、命令全失效（踩过）

### ② 让 pi 加载扩展

```
# 在 pi 里执行（热重载，不用重启）
/reload
```

加载成功的标志：日志或 `/feishu-sync` 命令可用（不会再掉进对话）。

### ③ 验证

```bash
# 看扩展是否起了注入端点（默认 8899）
curl -s http://127.0.0.1:8899/health
# 期望: {"ok":true,"workspace":"<项目名>","alias":"...","mirror":true,...}
```

然后手机飞书发 `@<工作区名> 测试` 或 `别名 测试`（如 `小明 测试`，≤4 字中文，不用打 @），
看消息是否注入当前会话、回执是否回手机。

---

## 2. 桥地址怎么定（三选一）

| 方式 | 命令 | 适用 |
|---|---|---|
| **自动发现（推荐）** | 什么都不设，扩展 UDP 广播探测局域网桥 | 桥和 client 在同网段 |
| 环境变量 | `export PI_BRIDGE_URL=http://<bridge-ip>:8799` | 自动发现失败/跨网段 |
| 写进启动配置 | 把 `PI_BRIDGE_URL` 加进 pi 启动脚本/shell rc | 每次自动带上、心跳保活 |

> 扩展默认 `http://127.0.0.1:8799`，探活失败才走 UDP 发现。跨机务必确认发现能通（防火墙放行 UDP 8798 + TCP 8799）。

---

## 3. 工作区名 / 别名（手机 @ 谁）

- **工作区名** = `basename(cwd)`（写死在扩展里）。cwd=`<project>/AIgateway` → 工作区 `AIgateway`。
- **会话别名** = `<workspace>.<session>`；pi 里 `/name pdf` → `AIgateway.pdf`。
- **没起名**：用 `<workspace>.<pi会话名>`，再退到 `<workspace>.<pid后四位>`。
- 手机发 `@AIgateway.pdf` 或 `@pdf` 都能点到那个会话；都不中**不猜**（回"没找到"）。

> 切片做法：同一目录开 N 个会话 → 每个 `/feishu-sync alias <切片名>` → 手机 `@AIgateway.pdf` 精确点名。

---

## 4. client 侧脚本索引（scripts/）

| 脚本 | 角色 | 用途 |
|---|---|---|
| `extensions/feishu-sync.ts` | **client 核心** | pi 扩展：监听 8899，收桥推→注入当前会话→镜像回手机 |
| `scripts/client/client.mjs` | client 统一入口 | `status/register/pull/send/serve/agent` 六合一 |
| `scripts/client/config.mjs` | client 配置 | 桥地址自动发现 + 工作区/端口解析 + 持久化 |
| `scripts/client/install.sh` | client 安装 | 一键起注入端点常驻 + 注册 + 各平台调度 |
| `scripts/feishu-inbox.mjs` | client（pull） | 无注入端点时被动拉消息 |
| `scripts/remote-agent.mjs` | client（pull 循环） | 拉→`pi -p` 处理→回传（**注意：起新进程，不进当前会话**） |
| `scripts/pi-api.mjs` | client HTTP 客户端 | `send/inject/reload/health/webai`（只用 Node 发请求，避免中文乱码） |
| `scripts/feishu-bridge.mjs` | **server（桥）** | 桥核心，**mac 跑，client 不碰** |
| `scripts/bridge-lan.mjs` | server 发现层 | UDP 发现 + HTTP 接口，**桥侧** |
| `scripts/feishu-bridge.sh` | server 启停 | 桥的 start/stop/status，**mac 跑** |
| `up.sh` | **server 一键启动** | 桥 + relay + Chrome + cdp + pdf 自检，**只在 mac 跑** |
| `tools/selftest.sh` | 自检 | 一屏 ✅/❌ 健康检查 |

> **server/client 分界**：`feishu-bridge.mjs` / `bridge-lan.mjs` / `feishu-bridge.sh` / `up.sh` = **server（桥）**，只在 mac。其余 `client/` + `feishu-inbox` + `remote-agent` + `pi-api` + `feishu-sync.ts` = **client**。

---

## 5. 三种接入模式（按需选）

| 模式 | 命令 | 特点 | 适用 |
|---|---|---|---|
| **A. 注入当前会话（推荐）** | 装 `feishu-sync.ts` 扩展 + `/reload` | 消息进**正在跑的会话**，你在这能看到 | 日常对话、接着聊 |
| B. pull 被动拉 | `node scripts/feishu-inbox.mjs --workspace X --wait 60` | 无注入端点，定时拉一条 | 临时、无扩展环境 |
| C. pull 循环 + 新进程 | `node scripts/remote-agent.mjs --workspace X` | 拉→`pi -p` 起**新进程**处理→回传 | 派活给后台干（**不进当前会话**） |

> **A 和 C 的本质区别**：A 注入当前会话（你盯着的对话）；C 起新 pi 进程（独立后台）。手机消息要进当前对话，用 A。

---

## 6. 定时任务 / 后台常驻（client 侧）

pi 本身不会定时任务，client 要后台常驻有三个办法：

| 平台 | 机制 | 命令 |
|---|---|---|
| Linux | systemd timer / service | `systemctl --user enable --now feishu-client` |
| Windows | Task Scheduler | `schtasks /create /tn feishu-client /tr "node client.mjs serve" /sc minute /mo 5` |
| mac | launchd | `launchctl load ~/Library/LaunchAgents/feishu-client.plist` |

> client 的 `serve` 模式（注入端点）必须**常驻**，否则桥探活失败会摘除注册。用上面任一调度器保活。

---

## 7. 排障速查

| 现象 | 查什么 |
|---|---|
| 手机发了没反应 | `curl http://<桥>:8799/health` 看 agents 数；`/feishu-sync status` 看本会话 |
| 桥认不到本机 | `curl http://<桥>:8799/agents` 看 injectUrl 指向谁；本机 8899 是否活着 |
| 注入返回 `handled:true` 而非 `injected` | **扩展是旧实例**——`/reload` 重载新版 |
| 注入返回 stale ctx 500 | 会话被替换/reload 后旧 ctx 失效——`/reload` 或重开会话 |
| 回执不到手机 | `feishu.json` 在桥侧（mac）；client 走中枢代发，查 `PI_BRIDGE_URL` 是否指向桥 |
| 两台机器抢消息 | 一个局域网只一个桥；client 用 `PI_FEISHU_BRIDGE=lan`（只探测不起桥） |
| 中文乱码 | 用 `pi-api.mjs`（Node 发请求），别用 Git Bash 的 curl.exe |

---

## 8. 铁律（违反必翻车）

1. **一个局域网只一个桥**——client 不起桥（`feishu-bridge.sh`/`up.sh` 只在 mac）。
2. **一个 appId 只一个长连接消费者**——两个客户端会抢消息。
3. **凭据只留桥**——client 不散 appSecret，一律中枢代发。
4. **`.secrets/feishu.json` 不外发**——打包/同步时排除。
5. **局域网 ≠ 可信**——桥 HTTP 带 token；注入端点（A.7+）远程投递只认桥签名、token 仅限回环；pi-to-pi 强制发件人签名；注册（A.8+）强制签名自证+端点公钥绑定；发现应答不再广播 token。

### 安全边界与已知取舍（2026-12-30）

- **密钥按 workspace 隔离**：`~/.pi/feishu-bridge/ssh-key.feishu-<workspace>-<cwd哈希8位>`——同机多窗口各自独立身份，桥侧 `authTokens[指纹]→workspace` 不会互相覆盖（P1 修复：旧版同机共用一把钥匙 → 非最后登记者发起 pi-to-pi 报 403 mismatch）。
- ~~UDP 发现响应明文广播桥 master token~~ **H-1 已关闭（A.8）**：发现应答不再带 token；client 身份 = 注册签名自证（reg-v1）+ 端点公钥绑定，Bearer 回退本机公钥指纹。

### Round B 签名信任模型（A.7 签名 + A.8 注册自证，2026-12-30 已落地）

- **桥身份密钥**：`.secrets/bridge-key{,.pub}`（RSA-2048，首启生成，私钥 0600）。启动日志打「桥身份公钥指纹 SHA256:…」——**供用户 TOFU 带外核对**。
- **公钥分发**：UDP 发现应答 + /register 应答都带 `bridgeKey`；client 首见缓存 `~/.pi/feishu-bridge/bridge-key.pub`（0600，SSH known_hosts 语义）。
- **TOFU**：后续桥公钥不一致 → **拒投递 + 大声报警**（可能桥重建或 MITM）；手动恢复 = 核对指纹后删 `bridge-key.pub` 重启 client。
- **/inject 规则**：带签名 → 必须验真（fail-closed，不回退 token）；无签名 → 仅回环走 token（本地工具路径保留）；远程无签名 → 401。**INJECT_TOKEN 不再过网**（P0-1 杀：嗅探到的 token 无效）。
- **pi-to-pi**：发件人必须用本机 SSH 私钥签名（`pi2p-v1` 规范串），桥用注册公钥严格验（P0-2 杀：局域网冒充任意 workspace 失效）。
- **残余风险（已知）**：① 主动 MITM 抢跑 TOFU 首接触 → 需带外指纹核对（桥日志有指纹）；② 同名新端点注册仍可造成路由歧义（H-2 按 ipPort 端点绑定，不覆盖名称抢占）→ 靠现有 nameConflict 警告 + 409 歧义 + pi-to-pi 发件人签名兜底。H-1（UDP token 广播）与 H-2（端点注册投毒）均已在 A.8 关闭。

---

## 9. 新机器接入 checklist

```
□ 1. bash harness-install.sh --install（写 settings.json；自动清 ~/.pi/agent/extensions 重复副本）
□ 2. pi 里 /reload（或重启 pi）
□ 3. curl http://127.0.0.1:8899/health → ok:true
□ 4. 确认桥地址（自动发现 / PI_BRIDGE_URL）；bash harness-install.sh --status 看
□ 5. 手机发 @<工作区名> 测试 或 「别名 测试」→ 消息进当前会话 + 回执回手机
□ 6.（可选）/feishu-sync alias <名> 给会话起名（≤4 汉字，语音友好，免 @ 前缀匹配）
```

## 10. 常见问题（2026-12-25 新增）

| 现象 | 原因 | 解 |
|---|---|---|
| 敲 `/feishu-sync` 进对话不被拦截 | 扩展加载两次（全局 extensions 目录副本 + settings.json 指向）→ pi 把命令改名 `feishu-sync:1/2` | 删 `~/.pi/agent/extensions/feishu-sync.ts`，`harness-install.sh --install` 会清 |
| 手机发「小明测试下」（无空格）没反应 | 旧 bug：别名连写时整段被吃 → 正文变空 → 丢消息 | 已修（现在 `小明测试下` → 正文 `测试下`）|
| 桥日志 `跨机投递失败 EHOSTUNREACH` | mac 上桥进程无「本地网络」权限（macOS TCC）→ 访问不了局域网 | 已自动走 pull 队列，无需处理；若要恢复直接 push：mac 系统设置 → 隐私与安全性 → 本地网络 → 给 node 打开 |
| `~/.pi/agent/extensions/` 下还有 feishu-sync.ts | 重复副本 | 删掉（`harness-install.sh --install` 会自动清）|

---

## License

[MIT](../LICENSE) · Copyright (c) 2026 feishu-bridge contributors

No additional restriction; see [`LICENSE`](LICENSE) (same MIT text as the repository root).


---

## 安全审计状态（2026-12-30 第三方审计 → Round A 已修）

外部静态审计（`飞书桥客户端安全审计报告.md`）后已修复（Round A，均已部署实测）：
- **H-5** 明文兜底彻底移除：无公钥/加密失败 → 拒绝投递（fail-closed），明文路径绝不再携带 inject token；Feishu 侧失败转 pull 队列（client 主动拉取，不带 token）
- **H-6** autoEnroll/首人自举自动放行删除：未授权飞书用户只回显 open_id、绝不执行、绝不写配置
- **H-4(部分)/M-7** 注册 SSRF：injectUrl 主机名必须解析为私网段（10/8、172.16/12、192.168/16）或回环，公网/不可解析一律拒绝（实测 8.8.8.8 → 拒）
- **M-2** 桥全部 HTTP 请求体上限 4MB（超限 413，实测通过）
- **M-3** /ack 租约全串精确匹配（旧代码只取 id → 可越权 ACK 他人消息）
- **M-4** /who 纳入鉴权（401）；/health 只回最少字段（agents 详情走鉴权 /agents）
- **M-5** token 默认不再打印 stdout → 写 `.secrets/bridge-token.txt`（600）；需终端显示用 `PI_BRIDGE_SHOW_TOKEN=1`
- **低-1/2/3/4** execFileSync 漏导入、--setup 的 DEPS 未定义、token 比较改常量时间（timingSafeEqual，桥+client 两处）、/send 支持调用方 chat_id

**Round B 待做（信任模型重构，需协同升级全部 client）**：
- **H-1/H-2 已关闭（A.8）**：UDP 发现应答去 token + 注册签名自证（reg-v1，端点公钥绑定）+ client 对桥身份 TOFU
- **H-3** 公钥指纹即 Bearer token → 改为注册签名挑战（证明私钥持有）+ 桥签发高熵随机 token
- **H-4(余)** 注册绑定来源 IP（injectUrl 主机须等于请求来源）；fetch 按已解析 IP（防 rebinding）
- **H-7** 分发端点鉴权 + 包签名/校验和；mtime 自动重载加验签
- **M-1** 内网 TLS（或等价传输保护）；token 轮换
- **M-6** client 仍会读本机 feishu.json 直连 appSecret（同机桥+client 模式需要）→ 改由 hub 签发短时效凭据，远端 client 彻底不接触 appSecret
- **M-8** 跨 agent prompt 注入（collab/pi-to-pi 消息本质是不可信内容）→ 能力白名单 + 指令隔离（目标侧只执行声明过的命令集）

**部署边界**：仍建议仅限可信局域网（家庭 LAN）。共享网段/办公网/不可信网络 **不要部署**——H-1/H-2 已在 A.8 关闭（无 token 广播、注册须签名），但残余：TOFU 首接触 MITM + 同名端点歧义（见 Round B 节）；不可信网络还需 M-1 LAN TLS + 分发签名（后续批次）。
