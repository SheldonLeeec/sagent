# C-03 风险：MCP 握手版本写死

> 状态：`候选`
> 来源：`server/mcp.ts:171`；MCP 规范 2026-07-28（`InputRequiredResult` / `elicitation`）
> 依赖：无。但 C02 要接新件，绕不开它。

## 1. 问题

客户端握手写死了两件事：

```ts
await this.send('initialize', {
  protocolVersion: '2024-11-05',
  capabilities: {},          // 什么都不声明
  clientInfo: { name: 'sagent', version: '0.1.0' },
}, INIT_TIMEOUT)
```

后果分两层：

1. **功能缺失**：建在 MCP TS SDK v2（2026-07-28）上的服务器协商会退化，`tasks`、`elicitation` 一律拿不到；
2. **行为不确定**：服务端回的 `protocolVersion` 被我们直接忽略，后续请求仍按老版本发。老服务器能忍，新服务器未必。

顺带一个安全性质：因为我们声明不了 `elicitation`，服务器想弹审批也弹不出来，只能报错——**这是安全的失败**，但也意味着它没法「问人」。

## 2. 证据

| 项 | 现状 | 位置 |
| --- | --- | --- |
| 版本 | 写死 `2024-11-05` | `server/mcp.ts:171` |
| 能力 | `capabilities: {}` | 同上 |
| 协商 | 回包里的版本未读取、未使用 | `initialize()` 只 await，不解析 |

## 3. 最小验证动作

一句话：**起一个声明 2026-07-28 的最小假服务器，断言当前客户端握手后仍按老版本发请求。**

具体做法：

1. 写一个 30 行的 stdio 假服务器，`initialize` 回 `{ protocolVersion: '2026-07-28' }`；
2. 抓客户端后续 `tools/list` 的信封，确认它没带任何版本相关信息（当前确实没有）；
3. 改完后重跑，断言客户端记录了服务端版本并按它走。

## 4. 验收判据

- 客户端保存并使用服务端返回的 `protocolVersion`；
- 对老服务器行为完全不变（回归：现有 MCP 用例全过）；
- `capabilities` 按需声明（先只声明 `tools`，`elicitation` 等有 UI 再接）；
- 失败信息说清「版本不兼容」，不是干等 90 秒超时。

## 5. 明确不做什么

- 不实现 `tasks` 轮询（长任务先靠 run 自己的超时）；
- 不实现 `elicitation`（等审批队列有 UI 再说，见 C05）；
- 不做多版本并存适配层（单版本协商足够）。
