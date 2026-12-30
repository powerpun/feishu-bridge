---
name: feishu-bridge
description: 飞书 ↔ 本机/局域网 agent 的双向桥：手机发消息驱动会话、回答镜像回手机；一个局域网只允许一个桥（UDP 发现 ✓），其他机器用 pull 或注册注入端点接入。Use when the user says 手机控制 / 远程指挥 / 飞书桥 / 局域网桥 / 在飞书上发指令 / 让另一台机器也接飞书 / 把结果推我手机 / 手机上继续 / 远程派活 / 多台机器共用一个飞书.
---

# feishu-bridge — 用手机飞书指挥 agent

> **先进入库根**（`cd <skills 库根>`）；下文 `$S` = 库根

## ① 30 秒上手（照抄 ✓）

```bash
bash $S/up.sh --phone          # 起桥（要 .secrets/feishu.json 里配好 appId/appSecret/chatId ✓）
bash $S/up.sh --status         # 看：桥 / relay / 注入端点 / Chrome
# 然后在手机飞书里发：  @工作区名 你的问题
```

桥把消息路由到：**本机会话** → **局域网 agent** → **pull 队列**（三级 ✓，按顺序找 ✓）

### 名字怎么定（任务切片必看 ✓）

| 名字 | 规则 | 例子 |
|---|---|---|
| **工作区名** | `basename(cwd)`，写死在扩展里 | cwd=`/path/to/skills` → `skills` |
| **会话别名** | `<workspace>.<session>`；`/feishu-sync alias pdf` 落盘到 `<cwd>/.pi/feishu-alias/<pid>`（**每会话一份** ✓） | `skills.pdf` |
| 没起别名时 | 用 `<workspace>.<pi 会话名>`，再退到 `<workspace>.<pid 后四位>` | `skills.3412` |
| pi 的 `/name` | 只影响 `/resume` 列表；**别名会跟着它自动变** ✓（不作为路由键本身） |

`@名字` 的匹配顺序（`bridge-lan.mjs: matchSession`）：**别名精确** → 省略 workspace 前缀（`@pdf` → `skills.pdf`）→ 补前缀（`@skills.pdf` 而 alias 只存 `pdf`）→ workspace 包含（同工作区多会话时取**心跳最新**）→ cwd 包含 → 都没有就**不猜**（会回一句"没找到"）✓

> 切片做法：同一目录开 N 个会话 → 每个 ` /feishu-sync alias <切片名>` → 手机发 `@skills.pdf` / `@pdf` 精确点到那一个 ✓
> 回归测试：`node .pi/skills/feishu-bridge/scripts/dev/match-session-test.mjs`（14 断言，纯离线）

## ② 我想干什么 → 跑哪条

| 我想… | 命令 |
|---|---|
| 手机上**继续用这个会话** | 手机发 `@<你的工作区名> 问题` ✓ |
| 看桥活着吗 | 手机发 `/ping`（桥自己答 ✓ 不花 token ✓）|
| 看状态 | 手机发 `/status` |
| 让**另一台机器**也接进来（有注入端点）| **跑 pi + /reload 即可自动注册**（扩展 feishu-sync 启动 + 每 30s 心跳都 POST /register）；但**必须**先设桥地址：`export PI_BRIDGE_URL=http://<桥>:8799`（默认 127.0.0.1 会注册到自己 ✗）|
| **本机统一 client 入口（推荐，零硬编码）**| `node scripts/client/client.mjs status` 看状态；`serve` 起注入端点（收桥推→pi→回传，常驻）；`agent` pull 循环（无端点时被动拉）。桥地址自动发现（UDP，需桥带 ip 字段）或 `PI_BRIDGE_URL` 指定；工作区=basename(cwd)；本机 IP 自动探测 |
| 手工注册（没装扩展时）| `curl -X POST http://<桥>:8799/register -d '{"workspace":"macB","injectUrl":"http://<macB>:8899/inject"}'` |
| 另一台**没有端点**（任何 agent ✓）| `PI_BRIDGE_URL=http://<桥>:8799 node scripts/feishu-inbox.mjs --workspace macB --wait 120` |
| **主动推一条**到手机（零 token ✓）| `bash $S/up.sh notify "文本"` |
| 本机干的活要不要推手机 | 默认**只推飞书触发的** ✓；要全推 `/feishu-sync mode all` |

## ③ 三条铁律

1. **一个 appId 只能有一个长连接消费者** ✗ —— 两个客户端会**抢消息** ✓（你们踩过 ✓）
   → 客户端用 `PI_FEISHU_BRIDGE=lan`（只探测、不在本机起 ✓）；中枢用 `local`（默认 ✓）
2. **局域网 ≠ 可信** ✗ → 桥的 HTTP 必须带 token ✓（`--tokens-file` 可给每台独立 token ✓）
3. **别把 `.secrets/feishu.json` 外发** ✗（打包已排除 ✓）

## ④ 出问题

| 现象 | 做什么 |
|---|---|
| 手机发了没反应 | `bash $S/up.sh --status`；手机发 `/ping` 试桥 |
| **`/feishu-sync` 等命令进对话不被拦截** | 扩展加载两次（`~/.pi/agent/extensions/` 副本 + settings.json 指向）→ pi 把命令改名 `feishu-sync:1/2` → 删重复副本 + `/reload`（`harness-install.sh --install` 自动清）|
| 手机发「小明测试下」无空格没反应 | 旧 bug 已修（别名连写时整段被吃→空消息丢）；若仍坏检查桥是否最新版 |
| 桥日志 `EHOSTUNREACH` | mac 桥进程无「本地网络」权限（macOS TCC）→ 已自动走 pull 队列，无需处理；想恢复 push 去 mac 系统设置→隐私与安全性→本地网络给 node 打开 |
| **`/name` 等斜杠命令没反应** | 内置命令不走 prompt()：只有 `/name`、`/feishu-sync …`、`/skill:*` 能在飞书跑（`/new /model /compact` 必须回 pi 窗口）；命令代码改了 → 会话里 `/reload` + 重启桥 ✓ |
| 回执到了答案没到 | 镜像只在飞书触发的回合生效 ✓；跑 `bash $S/tools/selftest.sh` 查注入端点 ✓ |
| 两台机器抢消息 | 一台 `lan`、一台 `local` ✓ |
| 局域网连不上 | `curl http://<桥>:8799/health`；检查防火墙 ✓ |

## ⑤ English quick start

```bash
bash up.sh --phone                  # start the bridge (needs .secrets/feishu.json)
bash up.sh --status                 # bridge / relay / inject endpoint / chrome
# from your phone in Feishu:  @workspace your question
PI_BRIDGE_URL=http://<hub>:8799 node scripts/feishu-inbox.mjs --workspace macB --wait 120   # pull mode
bash up.sh notify "text"            # push a line to your phone (no token cost)
```
Rules: exactly ONE long-connection consumer per appId; LAN clients must use `PI_FEISHU_BRIDGE=lan`;
never ship `.secrets/feishu.json`.

## License

[MIT](../LICENSE) · Copyright (c) 2026 feishu-bridge contributors

No additional restriction; see [`LICENSE`](LICENSE) (same MIT text as the repository root).


