# C-02 工具：收信复用现成邮件 MCP

> 状态：`候选`（建议最先做）
> 来源：`@codefuturist/email-mcp` 0.6.0（镜像源已核）、`imap-mcp-server` 2.1.1、`Wh1isper/mcp-email-server`（429★）
> 依赖：需要 C03 的握手修复，否则新服务器可能退化。

## 1. 问题

自己写 IMAP 客户端，要处理的东西比看起来多：`UIDNEXT` 游标、编码（GBK/UTF-8/Quoted-Printable）、HTML 正文、附件、断线重连、IDLE 心跳。这些没有一项是「我们的产品差异」，全是基础设施税。

## 2. 证据

| 现成件 | 能力 | 已核 |
| --- | --- | --- |
| `@codefuturist/email-mcp` 0.6.0 | 52 个工具、IMAP IDLE 实时推送、多账号、附件 5MB、能从邮件抽 ICS | ✅ 镜像可拉 |
| `imap-mcp-server` 2.1.1 | 连接池、凭据 AES-256 加密 | ✅ |
| `Wh1isper/mcp-email-server` | 多账号、跨平台 | ✅ 429★ |

**关键前提（已核实代码）**：`server/mcp.ts` 把 MCP 的 `tools/call` 包成了 `Tool.run(args, ctx)`。这意味着 watcher **可以在服务端直接调用 MCP 工具，全程没有模型参与**——既拿到生态里最成熟的实现，又不把模型塞进轮询。

## 3. 最小验证动作

一句话：**在 `.data/mcp.json` 里配一个邮件服务器，断言工具列表 ≥ 40 个，且凭据不出现在任何日志里。**

具体做法：

1. 按 README 的 stdio 配置写进 `.data/mcp.json`；
2. 用现有「设置 → 连接器 → 检测」跑一遍，看返回的工具数与耗时；
3. 用一个故意错误的账号调一次 `list_messages`，确认报错是人话（而不是堆栈）。

## 4. 验收判据

- 启动日志出现「已接入 N 个 MCP 工具」，N ≥ 40；
- 检测页显示该服务器 `ok: true` 与耗时；
- 错误账号返回可读原因（认证失败 / 未开 IMAP），而不是超时；
- `grep` 日志与 `.data/audit/` 里搜不到授权码明文。

## 5. 明确不做什么

- 不改 `mcp.ts` 的传输层（stdio 够用，先不上 Streamable HTTP）；
- 不接 OAuth2（先支持「授权码 / 应用专用密码」这条路，覆盖面更大）；
- 不同时接两个邮件服务器（多账号留在 MCP 内部，我们只当它是「一个邮箱」）。
