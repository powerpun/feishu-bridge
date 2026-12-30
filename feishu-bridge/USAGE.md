# Pi-to-Pi 协作使用指南

## 前提条件

1. **桥已运行**：确保桥在局域网内运行（如 `<桥机器IP>:8799`，见桥启动日志）
2. **两个 pi 实例已注册**：
   - pi A（如 AIgateway）
   - pi B（如 temp）
3. **扩展已加载**：两个 pi 都加载了 feishu-sync.ts 扩展

## 基本使用流程

### 场景：pi A 请 pi B 分析日志

#### 步骤 1：pi A 发起协作请求

在 pi A 的会话中输入：
```bash
/feishu-sync collab temp 请分析这段日志并给出建议：[日志内容]
```

**输出示例：**
```
✅ 协作请求已发送到 temp
任务 ID: collab_1704067200000_abc123def
等待 temp 处理并回送结果...

temp 处理完成后，可以使用：
/feishu-sync reply collab_1704067200000_abc123def AIgateway 分析完成，建议如下...
```

#### 步骤 2：pi B 接收协作请求

pi B 会收到一条消息：
```
[COLLAB:collab_1704067200000_abc123def:FROM:AIgateway] 请分析这段日志并给出建议：[日志内容]
```

pi B 处理这个任务（分析日志）。

#### 步骤 3：pi B 回复结果

pi B 处理完成后，在 pi B 的会话中输入：
```bash
/feishu-sync reply collab_1704067200000_abc123def AIgateway 分析完成，建议如下：
1. 日志显示数据库连接超时
2. 建议增加连接池大小
3. 建议检查网络稳定性
```

**输出示例：**
```
✅ 回复已发送到 AIgateway
任务 ID: collab_1704067200000_abc123def
```

#### 步骤 4：pi A 收到回复

pi A 会收到一条消息：
```
[REPLY:collab_1704067200000_abc123def] 分析完成，建议如下：
1. 日志显示数据库连接超时
2. 建议增加连接池大小
3. 建议检查网络稳定性
```

pi A 可以继续处理这个结果。

## 完整示例

### 示例 1：简单的问答协作

**pi A（AIgateway）：**
```bash
/feishu-sync collab temp 今天天气怎么样？
```

**pi B（temp）收到消息后处理，然后回复：**
```bash
/feishu-sync reply collab_xxx AIgateway 今天是晴天，温度 25 度
```

**pi A 收到回复。**

### 示例 2：任务分发协作

**pi A（AIgateway）：**
```bash
/feishu-sync collab temp:8903 请帮我整理硬盘上的文件
```

**pi B（temp:8903）收到消息后处理，然后回复：**
```bash
/feishu-sync reply collab_xxx AIgateway 整理完成，共整理 100 个文件，分类为 5 个目录
```

**pi A 收到回复。**

### 示例 3：多轮协作

**pi A 发起请求：**
```bash
/feishu-sync collab temp 请分析这个数据集
```

**pi B 回复第一次结果：**
```bash
/feishu-sync reply collab_xxx AIgateway 数据集包含 1000 条记录，有 5 个字段
```

**pi A 可以继续追问：**
```bash
/feishu-sync send temp 请进一步分析这 5 个字段的相关性
```

**pi B 再次回复：**
```bash
/feishu-sync reply collab_xxx AIgateway 字段 A 和 B 相关性最高（0.85）
```

## 精确指定目标

如果有多个同名 workspace，可以用 `workspace:port` 精确指定：

```bash
# 指定 temp:8903
/feishu-sync collab temp:8903 请分析这段日志

# 回复时也要指定端口
/feishu-sync reply collab_xxx AIgateway:8899 分析完成
```

## 查看帮助

在 pi 会话中输入：
```bash
/feishu-sync
```

会显示所有可用命令和用法。

## 故障排查

### 1. 协作请求发送失败

**可能原因：**
- 目标 pi 未在线
- 网络问题
- 桥未运行

**解决方法：**
```bash
# 检查桥是否运行
curl http://<桥IP>:8799/health

# 检查目标 pi 是否在线
curl http://<桥IP>:8799/agents
```

### 2. 回复发送失败

**可能原因：**
- 原始发送方未在线
- collab ID 错误
- 网络问题

**解决方法：**
- 确认 collab ID 正确
- 确认原始发送方在线
- 检查网络连接

### 3. 消息未收到

**可能原因：**
- pi 未加载扩展
- 桥路由错误
- 目标 pi 的 inject endpoint 未启用

**解决方法：**
```bash
# 检查 pi 是否加载扩展
# 在 pi 会话中输入 /feishu-sync，看是否有响应

# 检查桥日志
tail -f ~/.pi/feishu-sync.log
```

## 高级用法

### 自动化协作

可以在 pi 的脚本中自动调用协作：

```typescript
// 在 pi 扩展中调用
const result = await sendToPi('temp', '请分析这段日志', chatId);
if (result.ok) {
  console.log('协作请求已发送');
}
```

### 批量协作

可以向多个 pi 发送相同的请求：

```bash
/feishu-sync collab temp1 请分析这段日志
/feishu-sync collab temp2 请分析这段日志
/feishu-sync collab temp3 请分析这段日志
```

然后分别收集回复。

## 注意事项

1. **collab ID 唯一性**：每次协作请求会生成唯一的 collab ID，回复时必须使用正确的 ID
2. **目标必须在线**：目标 pi 必须已注册且在线
3. **超时处理**：请求超时时间为 10 秒，回复超时时间为 6 秒
4. **消息大小限制**：消息最大 20000 字符
5. **安全性**：发送方必须已注册，支持 RSA 加密

## 命令速查

| 命令 | 用途 | 示例 |
|---|---|---|
| `/feishu-sync collab <ws> <task>` | 发起协作 | `/feishu-sync collab temp 分析日志` |
| `/feishu-sync reply <id> <from> <result>` | 回复协作 | `/feishu-sync reply collab_xxx AIgateway 完成` |
| `/feishu-sync send <ws> <msg>` | 发送消息 | `/feishu-sync send temp 你好` |
| `/feishu-sync` | 查看帮助 | `/feishu-sync` |

## 总结

pi-to-pi 协作模式允许 pi 实例之间互相发送消息和协作完成任务。主要命令：

1. **发起协作**：`/feishu-sync collab <workspace> <task>`
2. **回复协作**：`/feishu-sync reply <collab_id> <from_workspace> <result>`
3. **发送消息**：`/feishu-sync send <workspace> <message>`

这些命令让 pi 实例可以像一个团队一样协作完成任务！
