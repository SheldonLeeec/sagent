# API 与数据契约

下面的现状可从 [app/server/api.ts](../app/server/api.ts) 和 [app/src/model.ts](../app/src/model.ts) 核对。目标契约用于 S1 设计评审，接口名称、字段及持久语义尚未生效。

## 当前本机接口

| 方法 | 入口 | 请求 / 响应 |
| --- | --- | --- |
| GET | `/api/info` | 返回 `{ directory }`。 |
| POST | `/api/workspace` | 传 `{ directory }`，返回解析后的本机目录与 `skills` 名单。 |
| POST | `/api/complete` | 传 `provider`、`model`、`messages`，返回 `{ text }`。消息由 `role` 与 `content` 组成。 |
| POST | `/api/execute` | 在模型字段上附 `directory`、`skills`、可选 `session` 和 `readOnly`。调用 OpenCode，返回 `{ text, tools, session? }`。 |

Provider 当前记录显示名、基地址、默认模型和密钥环境变量名。API 仅面向本机，密钥在服务端解析。错误体为 `{ error }`，客户端连接关闭会尝试中止该请求。当前接口无持久运行、事件订阅或独立权限审批契约。

## 目标运行 API（提案）

| 操作 | 建议入口 | 行为 |
| --- | --- | --- |
| 创建运行 | `POST /api/v1/runs` | 提交模式、工作区引用、角色版本、输入、工作流版本和幂等键；持久化后返回 `runId` 与初始状态。 |
| 查询状态 | `GET /api/v1/runs/{runId}` | 返回运行和节点快照、预算、终止原因及最新事件游标。 |
| 重连与回放 | `GET /api/v1/runs/{runId}/events?after={seq}` | 按运行内单调序号补历史事件并订阅后续状态；断线可重试。传输选型待定。 |
| 运行控制 | `POST /api/v1/runs/{runId}/actions` | 接收暂停、恢复、取消、审批及受约束重试；携带动作幂等键和期望版本。 |
| 交接、证据和产物 | `GET /api/v1/tasks/{taskId}/handoffs`、`GET /api/v1/artifacts/{artifactId}` | 授权后读取版本、内容和产物元数据，可区分声明、实测、失败及未验证。 |

事件最小字段为 `schemaVersion`、`runId`、`seq`、`type`、`occurredAt`、`payload`，可附 `nodeId`、`taskId`、`attemptId` 和 `actorId`。节点运行持有输入与输出契约、执行配置版本、状态、错误、执行时间、产物引用及尝试次数。提交、响应、运行和节点状态分开。API 错误使用稳定错误码、可读说明和请求 ID，区分无权限、状态冲突、输入无效和可重试错误。

## 目标交接结构（提案）

```json
{
  "schemaVersion": 1,
  "handoffId": "handoff-01",
  "version": 2,
  "taskId": "task-42",
  "runId": "run-03",
  "fromAgentId": "implementer-01",
  "toAgentId": "reviewer-02",
  "goal": "生成并验证项目计划",
  "inputs": [{ "artifactId": "brief-01", "version": 1 }],
  "completedWork": ["按范围、风险和验收整理计划"],
  "artifacts": [{ "artifactId": "plan-01", "version": 2 }],
  "changedFiles": ["deliverables/plan.md"],
  "testResults": [{ "checkRunId": "check-04", "status": "passed" }],
  "unresolvedIssues": [],
  "nextSteps": ["核对验收项与输入约束"],
  "createdAt": "2026-12-03T00:00:00Z"
}
```

Markdown 由同版本 JSON 生成。读写按权限与期望版本校验，冲突保留原记录并反馈给调用方。产物引用解析到受管工作区、大小、校验和和可选 Git 提交；检查结果引用实际执行记录、退出状态和日志。运行恢复时以已保存的节点状态及验证证据决定重试或对账。

## 当前持久运行接口

| 方法 | 入口 | 请求 |
| --- | --- | --- |
| POST | `/api/runs/start` | `{ id, run }`，ID 为客户端生成，重复请求返回同一运行。 |
| POST | `/api/runs/status` | `{ id }`，读取运行快照及记录。 |
| POST | `/api/runs/cancel` | `{ id }`，在拥有该运行的本机进程上持久记录取消并请求中断。 |

响应统一包含 `{ id, status, entries }`。状态为 `running`、`completed`、`failed` 或 `cancelled`。记录 ID 稳定，页面刷新后可去重恢复显示。HTTP 断开不会取消已受理运行。

## 桌面 API 凭据

`/api/credentials/status`、`/api/credentials/save` 和 `/api/credentials/remove` 接收 POST JSON。状态可不传 `provider` 以查询能力，具体连接只传 `provider.id` 和 `provider.url`。保存额外传入 `key`。接口仅返回凭据可用和已保存状态。保存与删除仅在 Windows 桌面凭据服务可用时启用。模型请求在后端解析凭据，优先使用该连接 ID 与规范化地址的已保存 Key，再读取配置的环境变量。
