# feishu-bridge

**一个局域网只一个桥、多机多会话零配置**

> **状态：alpha / 自托管**。仅在个人局域网内、Win / macOS / Linux 上测试过，网桥部署在 Mac；**多账户场景未深入测试**。未在生产飞书工作区、多桥或大规模部署上做端到端验证，仅建议在可信局域网内自用。安全模型与已知限制见 [SECURITY.md](SECURITY.md)。

手机飞书的消息经局域网里唯一的一台桥，投到多台机器上的多个 pi 会话，回答沿原路镜像回手机。新机器接入不需要飞书凭据、不需要 npm 依赖。

## 快速开始

**认证**：桥首次启动仍会打印 `PI_BRIDGE_TOKEN`（本地无签名工具路径用）；2026-12-30 A.8 起 pi 扩展走 SSH 密钥签名 + `reg-v1` 自注册，无需手动配 token。详见接入手册第 8 节。

```bash
git clone https://github.com/powerpun/feishu-bridge.git && cd feishu-bridge/feishu-bridge
node scripts/feishu-bridge.mjs --login          # 扫码建应用拿 appId/appSecret，详见下节
bash scripts/feishu-bridge.sh --start           # 起这一网段唯一的桥；日志打印 PI_BRIDGE_TOKEN
export PI_BRIDGE_TOKEN=<上一步日志中的 token>   # 每台 client 都要设
bash tools/selftest.sh                          # 一屏健康检查
```

新机器接进桥：`bash harness-install.sh --install` → pi 里 `/reload` → `curl -s http://127.0.0.1:8899/health`。完整接入手册见 [feishu-bridge/README.md](feishu-bridge/README.md)。

要求 Node.js ≥ 18（开发/测试 22+）、Python 3（仅安装脚本）、飞书开放平台自建应用、桥与 client 同网段。8799（桥 HTTP）、8798（UDP 发现）、8899（注入端点）**不要暴露到公网**。详见 [PREREQUISITES.md](feishu-bridge/PREREQUISITES.md)。

## 飞书应用与 appSecret（第 2 步到底干了啥）

桥用飞书开放平台的**自建应用 + 长连接**收发消息，不需要公网回调地址。

| 步骤 | 做什么 |
|---|---|
| 1 | `node scripts/feishu-bridge.mjs --login`：打印扫码链接（10 分钟有效），手机飞书扫码或电脑浏览器打开；确认页已预填机器人能力、`im:message` / `im:message:send_as_bot` 权限和 `im.message.receive_v1` 事件 |
| 2 | 授权后 SDK 自动拿到 **App ID (`client_id`)** 与 **App Secret (`client_secret`)**，写入 `feishu-bridge/.secrets/feishu.json`（已被 `.gitignore` 排除，不进 git） |
| 3 | **SDK 代设不了、必须手工做**：飞书开发者后台 → 你的应用 → 事件与回调 → 订阅方式 → 选「**使用长连接接收事件**」→ **创建版本并发布**（权限/事件改过不发布不生效） |
| 4 | 把机器人拉进会话：私聊它或在群里 @它。然后 `bash scripts/feishu-bridge.sh --start`；`node scripts/feishu-bridge.mjs --whoami` 可核对 appId、白名单和机器人所在会话 |

已有飞书应用、不想扫码：手动把凭据写进 `feishu-bridge/.secrets/feishu.json`：

```json
{ "appId": "cli_...", "appSecret": "...", "allow": [], "requireAddress": true }
```

`allow` 是用户 open_id 白名单（空数组 = 首条消息回显你的 open_id，之后填进去）；`requireAddress: true` 表示只处理指定了工作区/别名的消息，省 token。

## 好玩的地方：别名 + 手机语音直接喊

一个网段一个桥是架构约束，真正顺手的是**不用记 IP、不用打 @、对着手机说句话就能把指令塞进指定窗口**：

```bash
# 在 pi 里给当前会话起个短名（≤4 个汉字，语音识别最稳）
/feishu-sync alias 小明
```

| 手机飞书里怎么发 | 实际发生 |
|---|---|
| 语音转文字：「**小明，帮我看看日志**」 | 不用打 @、不用挑会话；首词「小明」命中别名，正文「帮我看看日志」注入这个窗口，回答镜像回手机 |
| 连写：「**小明测试下**」 | 也认，只剥「小明」两字，正文「测试下」完整保留 |
| 「**@pdf 这份文档总结一下**」 | 精确点名另一个会话（同目录开多个窗口切片，各自 `/feishu-sync alias pdf`） |
| 别名起少了：「**小 测试**」 | 不猜、不误触，不会发错窗口 |

细节：别名以 `<workspace>.<短名>` 注册到桥，本地存 `<cwd>/.pi/feishu-alias/<pid>`（每会话一份，不互相覆盖），并同步到桥、pi 重启后恢复；没手动起名时首条消息会自动派生一个名字（中文 ≤8 字），随时 `/feishu-sync alias <名字>` 改。免 @ 是**单向前缀匹配**（输入 ⊇ 别名，少字不命中），分隔符支持空格 / 逗号 / 冒号 / 顿号 / 句号；`@工作区.别名`、`@别名:端口` 也可精确点名，都不中直接回「没找到」，不乱发。

`/ping` 桥自己答（不花 token），`/status` 看状态；默认只把飞书触发的回合镜像回手机，`/feishu-sync mode all` 可改成全推。

## 可验证，而不是形容词

**12 条真实 HTTP 负向断言接进 `--verify`**：`tools/negative-test.mjs` 起真实 HTTP 服务，覆盖无 token 401、错 token 403、越权 `pull` / `register` / `alias-save` / `alias-restore` / `ack` 403、正确 token 200、通配管理员 token 行为；`selftest.sh` 与 `pack.sh --verify` 都调用它，再加敏感串扫描，任一失败 `--verify` 非零退出。

```bash
# 在仓库根运行
node feishu-bridge/tools/negative-test.mjs
bash feishu-bridge/tools/selftest.sh
```

`MANIFEST.sha256` 自检只证明文件与清单一致。

## Pi-to-Pi 协作与手机图片（A.8 / A.9）

已按原路径替换 `feishu-bridge/` 下的客户端与桥文件，两台 pi 可互相派任务的**目标驱动闭环**：A 发任务带 `goal:`，B 处理并回传，A 对照目标评估，未达成 `collab-followup` 继续追问，`collab-done` / `collab-cancel` 才关闭；系统绝不自动关。两端只需连得上同一个桥，无需互相直连。

> **collab 自 A.9 起默认关闭**（防协作消息误投到别的窗口污染会话上下文）。确需使用先 `/feishu-sync collab-on` 显式打开（内存态，`/reload` 后回到默认关闭）；关闭期间入站协作消息一律拒收不注入并回执告知发起方。

```bash
/feishu-sync collab-on                                  # 显式打开（默认关闭）
/feishu-sync collab <目标[:端口]> <任务> goal:<完成标准>
/feishu-sync collab-status
```

- 手机发图片已实测跑通：桥下载后存盘共享图片目录，`/images/<name>` 供 pi 自取并附路径给多模态模型读取（无需 base64 内联）。
- 协作玩法见 [COLLAB.md](feishu-bridge/COLLAB.md) / [USAGE.md](feishu-bridge/USAGE.md)，接入手册见 [feishu-bridge/README.md](feishu-bridge/README.md)。
- A.8 签名信任模型：桥身份公钥 TOFU、`reg-v1` 注册签名自证、`pi2p-v1` 发件人签名，UDP 发现应答不再广播 token；详见接入手册「安全边界与已知取舍」。

## 文档

| 文件 | 内容 |
|---|---|
| [feishu-bridge/README.md](feishu-bridge/README.md) | Client 接入操作手册 |
| [feishu-bridge/SKILL.md](feishu-bridge/SKILL.md) | 用法速查 |
| [feishu-bridge/COLLAB.md](feishu-bridge/COLLAB.md) / [USAGE.md](feishu-bridge/USAGE.md) | Pi-to-Pi 协作与完整玩法 |
| [SECURITY.md](SECURITY.md) | 信任模型、密钥处理、已知限制、报漏洞渠道 |
| [RELEASE_NOTES.md](RELEASE_NOTES.md) / [CHANGELOG.md](CHANGELOG.md) | 发行说明 / 变更记录 |

## License

[MIT](LICENSE) · Copyright (c) 2026 feishu-bridge contributors
