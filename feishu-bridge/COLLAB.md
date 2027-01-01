# Pi 协作模式（collab）——目标驱动闭环

> ⚠️ **2026-12-31 起 collab 默认关闭**（用户规则：防协作消息污染会话上下文）。显式打开：`/feishu-sync collab-on`（内存态，/reload 后回默认关闭）。关闭时：入站 collab/followup/reply 一律拒收不注入（回执同步告知发起方）、巡检提醒暂停、发起命令拒绝并提示先打开。

两台机器上的 pi 互相派任务：A 发任务（带**用户定的目标**）→ B 处理并回复 → A 对照目标评估 → 未达成继续追问，**达成才结束**。

## 核心原则：不确定就不停

- **回复到达 ≠ 完成**。B 的回复只是「一轮结果」，A 侧状态进 `awaiting-eval`（待评估）
- **只有两条关闭路径**，都由人/模型显式触发：
  - `collab-done <id>` —— 目标达成，关闭
  - `collab-cancel <id>` —— 放弃，关闭
- **系统绝不自动关闭**：超过 120 分钟（`PI_COLLAB_TIMEOUT_MIN` 可改）没动静 → 只发**提醒**催评估/追问，状态保持不变。评估时拿不准 → 一律当「未达成」，继续

## 网络拓扑：不需要两台机器互通

```
pi A ──→ 桥 (Mac, 8799) ←── pi B (Windows)
     └── 各自只需能连上桥（出站），互相不需要直接访问 ──┘
```

「A 访问不了 B」不影响协作——投递全程走桥中转。

## 1. 怎么发起

在 **pi A** 的会话里：

```
/feishu-sync collab PrecisePrompt:8899 交叉验证飞书桥的稳健性 goal:双方确认加密链路且消息双向送达
```

- `goal:` 后面是**完成标准**（结束标志），可省略（省略 = 对方回复即视为完成候选）
- 目标建议带端口（`ws:port`），同名 workspace 不会投错
- 返回任务 ID

## 2. B 收到什么（格式化器）

B 的模型看到的不是裸文本，而是明确指令（协议随消息走，不依赖模型预知协议）：

```
【协作任务】…
任务 ID: collab_xxx
发起方: AIgateway:8899
完成标准（目标）: 双方确认加密链路且消息双向送达
任务内容: 交叉验证飞书桥的稳健性

你需要做的:
1. 完成上述任务；
2. 回复前先对照「完成标准」自查：未达标就继续做，或在结果里如实说明差距；
3. 完成后必须回传：/feishu-sync reply collab_xxx AIgateway:8899 <结果内容>
```

## 3. 闭环怎么转

```
A 发起 ──→ B 处理 ──→ B reply ──→ A 收到【协作结果】（含目标+轮次）
                                        │
                            A 的模型对照目标评估
                           ┌────────────┴────────────┐
                     达成 → collab-done          未达成/不确定 → collab-followup <id> <反馈>
                       （关闭 ✅）                      │
                                                  B 收到【协作反馈】→ 改进 → 再 reply
                                                        └────→ 回到评估（轮次 +1）
```

- A 收到回复时，消息里直接给出两条指令（done / followup），并写明「不确定就当未达成，不要停」
- 多轮循环：每次 followup 轮次 +1，直到 done/cancel
- 对方长时间不回（如死机）→ A 侧定时提醒「可追问或取消」，**不自动关**

## 命令一览

| 命令 | 作用 |
|---|---|
| `/feishu-sync collab <目标[:端口]> <任务> [goal:<完成标准>]` | 发起 |
| `/feishu-sync collab-followup <id> <反馈>` | 未达成，追加一轮 |
| `/feishu-sync collab-done <id>` | 目标达成，关闭（唯一正常关闭） |
| `/feishu-sync collab-cancel <id>` | 放弃，关闭（唯一取消） |
| `/feishu-sync collab-status` | 查所有任务状态（等回复/待评估/完成/取消） |

## 版本要求

- **pi-to-pi 协作要求两端 A.7+**（2026-12-30 Round B 签名信任模型）：pi-to-pi 强制发件人签名（client 用本机 SSH 私钥签规范串，桥严格验）；老客户端（≤A.6）发起 pi-to-pi → 401。**client 全功能要求 A.8+**：注册改签名自证（reg-v1）+ 端点公钥绑定，发现应答不再带 token——A.7 client 只能靠存量 master Bearer 存活，新发现路径已断（Round B.2 H-1/H-2）
- 老客户端飞书消息不受影响（桥过渡期用密文内 token 投递），但收裸文本、不支持 followup 闭环
- Windows 更新：拉取 `feishu-bridge-client-*.tar.gz` 分发包 → 覆盖 `feishu-sync.ts` → `/reload`；或从桥拉单文件 `GET /client/feishu-sync.ts`（md5 校验后替换）

## 注意

- 状态是**内存态**：`/reload` 后丢失（迟到的回复仍会正常显示，只是不再有提醒；followup 会提示重新发起）
- B 的执行占用 B 的 token 与时间；大文件不要塞任务文本（给路径，各自读）
## 自主升级 & 远程 reload 操作要旨（2026-12-30，Windows 侧实测沉淀）

- **inject 鉴权（A.7+）**：远程投递只认**桥签名**（`{encrypted, ts, sig}`——桥私钥签密文，client TOFU 验签后执行）；`{"text","token"}` 仅限**回环 127.0.0.1**（pi-ops-reload 等本地工具仍用此路径），远程裸 token → 401。Authorization 头一直无效。
- **远程 reload**：注入 `text="/reload"` → client 先回执、再 300ms 后重载（忙碌窗口礼貌拒绝不打断）；端点断 1-2 秒，pid 不变会话保留。命令行工具 `tools/pi-ops-reload/pi-ops-reload.mjs`：本机 `--ports 8899,8900 [--verify]` 批量 / 跨机 `--hub http://<桥>:8799 --workspace <我的ws>[,<跳过ws>...]` 滚动（跳过名单防误弹自己），`--dry` 只打计划零请求。
- **验证三板斧**：① `/health` 可达 ② `~/.pi/feishu-bridge/` 出现新钥 `ssh-key.feishu-<workspace>-<hash8>`（P1 隔离生效）③ 桥心跳 ≤30s 新鲜（/agents at 时间戳）。
- **⚠ 并发 reload 陷阱**：多窗同时 reload 会端口互换（同 pid 端点身份错位），`:port` 精确制导短暂失效，心跳重登记 ≤30s 自愈——批量 reload 后按 workspace 名路由或重查 /agents 再精确投递。
- **分发端点**：`GET http://<桥>:8799/client-package.tar.gz`（整包）/ `/client/feishu-sync.ts`（单文件），无鉴权（LAN 信任边界，见 README 安全边界节）。
- **歧义寻址 409**：pi-to-pi `to_workspace` 裸名命中多个 agent → 409 返回候选列表，必须用 `workspace:port`（「必须指定」的机制级保证）。
- **明文降级已移除**：decrypt-failed 不再明文重发（fail-closed，防篡改密文逼桥降级）；无公钥目标 → 拒绝 push（消息转 pull 队列，队列不携带 token）。
- **pi-to-pi 发件人签名（A.7+，P0-2 杀）**：所有 /pi-to-pi 必带 `{sig, ts}`——本机 SSH 私钥签 `pi2p-v1\n{from}\n{to}\n{text}\n{ts}`（RSA-SHA256/base64），桥用注册公钥严格验（缺签名 401 / ts 超窗 403 / 重放 403 / 验签失败 401）。**agent 裸 curl 桥直发 → 401（设计如此，那就是冒充面）**；正规通道：`/feishu-sync send <ws> <msg>` 命令（client 签名）或 collab 协议（client 侧自动签名回信）。
