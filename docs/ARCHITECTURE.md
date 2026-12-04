# 架构与技术选型

## 现在运行的架构

```mermaid
flowchart LR
  UI["React · App / Settings / React Flow"] --> Browser["浏览器编排 · meeting.ts / workflow.ts"]
  UI --> LS["localStorage · 工作区 / 角色 / 对话 / 画布"]
  Browser --> API["Vite 本机中间件 · server/api.ts"]
  UI --> API
  API --> LLM["OpenAI 兼容 API · 文本生成"]
  API --> OC["OpenCode CLI · 本机工具执行"]
  OC --> FS["工作区物理目录与 .sagent/opencode"]
```

| 层 | 已安装 / 实现 | 当前边界 |
| --- | --- | --- |
| 前端 | React 19.3.1、TypeScript 7.0.2、Vite 8.4.1。主界面在 [App.tsx](../app/src/App.tsx)，角色与连接配置在 [Settings.tsx](../app/src/Settings.tsx)。 | UI、会话状态与本地保存同处前端。 |
| 画布 | [Canvas.tsx](../app/src/Canvas.tsx) 直接使用 React Flow 13.0.3。 | 目前可编辑节点与连线、缩放和拖拽。领域模型引用库类型。 |
| Agent | Node.js 24 上的本机 [API 中间件](../app/server/api.ts) 启动 OpenCode CLI 1.19.6，并解析 JSON 事件。 | CLI 按当前系统账号权限运行，工作区完全权限是当前 UI 开关。只有基本的本机请求限制、模型地址校验和特定节点的 CLI 只读配置。 |
| 模型与技能 | [model.ts](../app/src/model.ts) 保存角色与连接描述。服务端调用 OpenAI 兼容 /chat/completions，在指定工作区发现技能并提供给 OpenCode。 | 暂无统一 Provider、Skill、MCP 或权限注册服务。 |
| 会议 | [meeting.ts](../app/src/meeting.ts) 运行主持人、固定轮询发言、交叉回应和轮次总结。 | 发言共享前序记录，初始发言未独立隔离，主持人动态点名、记忆、持久恢复和 Token/费用预算待实现。 |
| 工作流 | [workflow.ts](../app/src/workflow.ts) 校验 DAG，按阶段执行，通过分层并发等待各审核节点，可退回逐项重试。 | 调度随页面运行。交接是内存中的 Markdown 文本与浏览器记录，缺少结构化版本、任务队列与持久产物。 |
| 存储 | 浏览器来源下的 `localStorage` 保存配置和记录；OpenCode 使用 `.sagent/opencode`。 | 没有可跨端口读取的服务端业务库、运行检查点或后端事件流。 |
| 验证 | Node 自带测试、Oxlint、TypeScript/Vite 构建。 | 当前 4 个编排用例，端到端与恢复测试见 [PROGRESS.md](PROGRESS.md)。 |

## 下一版目标结构（提案）

```mermaid
flowchart TD
  UI["React · 员工 / 工作区 / 会场 / 画布"] --> API["服务端 API · 状态投影 / 事件订阅"]
  API --> Registry["员工 / Provider / Skills / MCP / 工作区"]
  API --> Service["会话 / 会议 / 工作流命令"]
  Service --> Runner["执行引擎 · 任务调度 · 状态检查点"]
  Runner --> Policy["权限 · 文件 · 工具 · 预算"]
  Runner --> Events["持久事件 · 日志 · 审计"]
  Runner --> Docs["文档 · 产物 · 交接版本"]
  Runner --> Engine["模型 / OpenCode 适配器"]
  Registry --> Store["元数据 · 状态 · 记忆"]
  Runner --> Store
  Docs --> Store
  Docs --> Artifacts["受管工作区 · 文件 · Git"]
```

- **共享注册与权限。** Agent Registry、Model Provider Registry、Skill Registry、MCP Registry 和 Workspace Manager 各自拥有实体与版本。Permission Manager 从用户授权、工作区、员工、模式、节点和运行快照计算有效能力，拒绝由工具输出、文档或后继节点自动扩大权限。Memory Manager 以员工、工作区和会议范围隔离记忆。
- **共享执行与证据。** Execution Engine 只依赖类型化的策略、模型、任务、存储和事件接口。Task Manager 管拆分、领取、依赖、状态和返工；File Manager 校验真实路径、工作区身份和访问范围；Document Manager 管 JSON/Markdown、校验值、版本和实际产物引用。
- **业务引擎。** 会议业务管理议程、独立初稿、主持动作、轮次、讨论关系、共识、记忆和报告。工作流编译版本化定义，执行节点并等待分支汇合，Meeting 节点调用同一个会议服务。Agent 会话只经统一模型、技能、工具和权限接口访问运行时。
- **持久运行。** 服务端受理后先持久化运行定义和输入，再确认请求。运行事件覆盖排队、执行、等待人工、暂停、恢复、失败、超时、取消和结束。UI 从事件游标重连，从快照重建状态。恢复时跳过已证实完成的副作用，对未知结果执行核对，避免重复改文件。回滚通过产物版本、工作树或补偿操作；外部副作用须显式声明能否补偿。

## 选型边界

保留 React、React Flow、TypeScript/Node 和 OpenCode 的已验证基线，优先找可直接调用的 OpenCode 组件及 SDK、可提取的 RondoFlow 或 LoopForge UI 组件。UI 组件选择先做许可证和契约验证。

后端 HTTP 框架、主存储和持久运行引擎尚未确定。首选验证现有 Node 生态的直接复用，包括独立 HTTP 服务、SQLite 本机存储、LangGraph.js 持久执行；同时比对 RondoFlow、LoopForge 的可提取实现及 Temporal 的恢复语义。SQLite、检查点、事务与事件游标的组合需实测。分布式数据库和调度服务随部署目标另行决策。具体取舍与批准条件见 [DECISIONS.md](DECISIONS.md)。

## 持久运行落地记录

会议和工作流的真实编排已移到 [运行服务](../app/server/runs.ts)。React 只提交请求、轮询事件和发送停止指令。LangGraph 保存运行级检查点，SQLite 保存模型调用结果、工具状态和可重放条目，数据位于 `.sagent/runs`。重启会继续先前运行并复用已保存的模型结果。对结果未知的工具调用，服务保留记录、停止流程并要求核对，避免重复执行。当前服务通过现有 Vite 本机入口运行，注册表、历史配置仍保存在浏览器；独立 HTTP 进程、事件增量传输和可回滚外部动作仍属后续阶段。
