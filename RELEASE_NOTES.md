# feishu-bridge 发行说明（最终整合版）

基于 `feishu-bridge-audit-20261229_1200`，整合剩余补丁与脱敏结果。

## 本版做了什么

**鉴权闭环**
- `client.mjs`、`remote-agent.mjs`、`feishu-sync.ts` 所有发往桥的请求统一读 `PI_BRIDGE_TOKEN` 并带 `Authorization: Bearer`；未设 token 时与无鉴权桥兼容
- `requireAuth(workspaceHint)` 真正生效：`/register`、`/pull`、`/inject`、`/ack`、`/alias-save`、`/alias-restore` 都传目标 workspace 做授权校验；token→workspace 映射不再只验有效性
- 首次启动生成的 token 映射为 `'*'`（初始管理员 token，可访问所有 workspace）；如需按 workspace 隔离，编辑 `.secrets/bridge-tokens.json` 为 `{"<token>": "<workspace>"}`
- `status` 不再把 401 误报成"未注册"，而是提示设置 `PI_BRIDGE_TOKEN`；`/agents` 返回真实 workspace 名（原来返回 ip:port 导致 status 误报）

**首次可用性**
- 「从 feishu.json 迁移」分支与「空壳」分支共用同一个启动口令，且都会打印一次；支持 `PI_FEISHU_BOOTSTRAP_PASSWORD` 预设（自动化部署用）
- SDK 锁定 `@larksuiteoapi/node-sdk@1.78.0`，不再 `@latest`
- 修掉脱敏留下的无效字面量（无效 IP 与路径字面量）与指向不存在 `cdp.mjs` 的能力位探测（改为 `PI_BROWSER_SKILL` 可配）

**防回归门禁**
- 新增 `tools/negative-test.mjs`：起真实 HTTP 服务，12 条断言覆盖"无 token 401 / 错 token 403 / 正确 token 200 / 越权 pull、register、alias-save、alias-restore、ack 403 / 本 workspace 200 / 通配管理员 token 行为"
- `tools/selftest.sh` 接入该门禁；`pack.sh --verify` 接入该门禁 + 敏感串扫描，任一失败非零退出

**脱敏与许可证**
- 清除内网固定 IP、开发机路径、内部技能名/缓存路径、公司名与个人邮箱、默认口令、示例用户名等全部残留
- 归档元数据中性化（uid/gid=0），运行期产物（`.secrets/`、`.state/`、`.pi/scratch/`）不入包
- LICENSE 为标准 MIT，根与技能目录两份一致，README/SKILL.md 的许可证段与之一致

## 快速验证过的行为

| 项 | 结果 |
|---|---|
| 真实桥首次启动 | ✅ 正常常驻，打印 token 与默认用户口令 |
| 用生成的 token 访问 `/agents` | ✅ 200；不带 token 401 |
| 客户端 `register`（带 `PI_BRIDGE_TOKEN`） | ✅ 200 |
| 客户端 `status` | ✅ "本工作区已注册" |
| 配置页用打印的随机口令登录 | ✅ 200 |
| 越权改其他用户 | ✅ 403 |
| 注入端点：错/无 token 403，正确 token 200 且调 pi | ✅ |
| injectUrl：本机放行 / 链路本地拒绝 / 端口越界拒绝 | ✅ |
| 12 条负向测试、四组自带测试、全量语法、清单 30/30 | ✅ 全过 |

## 部署要点（相对旧版的行为变更）

1. 桥首次启动会在日志打印 `PI_BRIDGE_TOKEN` 和配置页默认用户口令；**所有客户端**（含 pi 扩展）需设 `PI_BRIDGE_TOKEN`。
2. 缓存目录为 `~/.cache/feishu-bridge/im-bridge-deps`，首次启动下载锁定版本 SDK（旧缓存目录成孤儿，可删）。
3. `sync-to-mac.sh` 需显式 `MAC_IP=<桥所在机器IP>`。
4. 初始 token 是通配管理员 token；多用户隔离请编辑 `bridge-tokens.json` 按 workspace 分发不同 token。

## 已知遗留（非阻断，但公开发行前建议处理）

- 审计上下文已从公开树移出，改写为 `SECURITY.md` + `CHANGELOG.md`；带无法核对 commit 号的 AUDIT_README 已删除
- P1 层未动：lease/ACK 归属校验、session 级路由、队列 key 三处不一致/限长仅一处
- P2 层未动：`up.sh` 缺 agent-up.sh、`--login` 路径不一致、缺 `logs/`、`harness-install.sh --uninstall` 假报成功、`inject-cmd-test.mjs` 失败返回 0
- 许可证已改为标准 MIT（SPDX: `MIT`，GitHub 识别为 MIT license）；alpha 状态与上述 P1/P2 已知遗留不变
- 未在真实飞书开放平台、真实 pi 宿主与多台局域网设备上做端到端验证

## 边界

公开树已去除历史审计材料与无法核对的 commit 引用，可直接 `git init`。`MANIFEST.sha256` 自检只证明文件与清单一致。本说明不构成法律意见。

## 公开仓库版追加改动

- 删除 `audit-context/` 与 `AUDIT_README.md`（整份 BUG 清单不适合随公开仓库分发）
- 新增 `SECURITY.md`（信任模型、密钥处理、验证方式、已知限制、报漏洞渠道）、`CHANGELOG.md`、`.gitignore`
- 根 LICENSE 换为标准 MIT（SPDX: `MIT`），补齐根 README（alpha 状态前置 + 3-5 条可跑命令 + 负向断言说明）
- README 加 alpha 状态提示与"安全模型与已知限制"章节；README/SKILL.md 的许可证段修掉重复措辞
