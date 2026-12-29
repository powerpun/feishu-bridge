# feishu-bridge

**一个局域网只一个桥、多机多会话零配置**

> **状态：alpha / 自托管**。仅在个人局域网内、Win / macOS / Linux 上测试过，网桥部署在 Mac；**多账户场景未深入测试**。未在生产飞书工作区、多桥或大规模部署上做端到端验证，仅建议在可信局域网内自用。安全模型与已知限制见 [SECURITY.md](SECURITY.md)。

手机飞书的消息经局域网里唯一的一台桥，投到多台机器上的多个 pi 会话，回答沿原路镜像回手机。新机器接入不需要飞书凭据、不需要 npm 依赖。

## 快速开始

**踩坑第一步**：桥首次启动会在日志里打印一次 `PI_BRIDGE_TOKEN`；**所有客户端（含 pi 扩展）** 都要 `export PI_BRIDGE_TOKEN=<那串 token>`，否则 `/agents`、`/register` 一律 401。

```bash
git clone https://github.com/powerpun/feishu-bridge.git && cd feishu-bridge/feishu-bridge
node scripts/feishu-bridge.mjs --login          # 扫码建应用，凭据写入 .secrets/feishu.json
bash scripts/feishu-bridge.sh --start           # 起这一网段唯一的桥；日志打印 PI_BRIDGE_TOKEN
export PI_BRIDGE_TOKEN=<上一步日志中的 token>   # 每台 client 都要设
bash tools/selftest.sh                          # 一屏健康检查
```

新机器接进桥：`bash harness-install.sh --install` → pi 里 `/reload` → `curl -s http://127.0.0.1:8899/health`。完整接入手册见 [feishu-bridge/README.md](feishu-bridge/README.md)。

要求 Node.js ≥ 18（开发/测试 22+）、Python 3（仅安装脚本）、飞书开放平台自建应用、桥与 client 同网段。8799（桥 HTTP）、8798（UDP 发现）、8899（注入端点）**不要暴露到公网**。详见 [PREREQUISITES.md](feishu-bridge/PREREQUISITES.md)。

## 可验证，而不是形容词

**12 条真实 HTTP 负向断言接进 `--verify`**：`tools/negative-test.mjs` 起真实 HTTP 服务，覆盖无 token 401、错 token 403、越权 `pull` / `register` / `alias-save` / `alias-restore` / `ack` 403、正确 token 200、通配管理员 token 行为；`selftest.sh` 与 `pack.sh --verify` 都调用它，再加敏感串扫描，任一失败 `--verify` 非零退出。

```bash
# 在仓库根运行
node feishu-bridge/tools/negative-test.mjs
bash feishu-bridge/tools/selftest.sh
```

`MANIFEST.sha256` 自检只证明文件与清单一致。

## 文档

| 文件 | 内容 |
|---|---|
| [feishu-bridge/README.md](feishu-bridge/README.md) | Client 接入操作手册 |
| [feishu-bridge/SKILL.md](feishu-bridge/SKILL.md) | 用法速查 |
| [SECURITY.md](SECURITY.md) | 信任模型、密钥处理、已知限制、报漏洞渠道 |
| [RELEASE_NOTES.md](RELEASE_NOTES.md) / [CHANGELOG.md](CHANGELOG.md) | 发行说明 / 变更记录 |

## License

[MIT](LICENSE) · Copyright (c) 2026 feishu-bridge contributors
