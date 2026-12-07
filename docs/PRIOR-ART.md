# 他山之石：开源 Agent 项目的架构对照

> 2026-12-07。调研 AG-UI、OpenHands、Magentic-One、Aider、LangGraph、n8n、OpenAI Agents SDK、Temporal，
> 目的是回答一个问题：**我们接下来的三阶段，哪些坑别人已经踩过、哪些设计可以直接抄。**

## 0. 结论先行

1. **我们的主方向是对的。** 事件流作为唯一真相、起跑与订阅分离、执行环境抽象成端口 —— 这三条在 OpenHands、AG-UI、n8n 里都是同一个答案。
2. **但事件协议还差一层。** 缺信封字段（`parentRunId` / `subagentRunId` / `cause`），缺「中断」作为正常终态，缺共享状态的增量同步。这三样现在补是一天的事，等会议室和工作流写完再补是重构。
3. **`tool.call` 应该拆成「调用」和「结果」两个事件。** OpenHands 的 Action/Observation 是硬证据：不拆就没法表达「正在执行」，界面只能等结果回来才显示。
4. **上下文策略我们想错了。** 现在写的是「截断 + 摘要」，那是**丢信息**；Aider 的做法是**选信息**（repo map 常驻 + 工具按需展开）。差别是「模型失忆」和「模型知道去哪找」。
5. **「无进展检测」需要可执行结构。** Magentic-One 的 progress ledger 五问 + 停滞计数，正好补上 `ORCHESTRATION.md` 里最弱的一句话。

## 1. AG-UI：agent 与界面之间的事件协议

**它解决什么**：把「agent 跑到一半」这件事标准化成一条有序的、带类型的 SSE 事件流。

**关键机制**

| 机制 | 内容 |
| --- | --- |
| 事件族 | Lifecycle（`RUN_STARTED` / `STEP_STARTED` / `STEP_FINISHED` / `RUN_FINISHED` / `RUN_ERROR`）、Text（`TEXT_MESSAGE_START/CONTENT/END`）、Tool（`TOOL_CALL_START/ARGS/END/RESULT`）、State（`STATE_SNAPSHOT` / `STATE_DELTA`）、Activity、Subagent |
| 信封 | `type` / `timestamp` / `metadata`（开放键值，后写覆盖）/ `subagentRunId`（缺省表示属于父 agent） |
| 血缘 | `RunStarted.parentRunId` 指向同一 thread 里的上一次 run，「像 git 一样只追加」，支持分支与时间旅行 |
| 中断 | `RunFinished.outcome` 是判别联合：`success` 或 `interrupt{ interrupts[] }`。中断是**正常终态**，恢复靠「新 run + resume 数组」，不是挂一个内存回调 |
| 状态同步 | 全量 `STATE_SNAPSHOT` 打底，增量 `STATE_DELTA` 用 RFC 6902 JSON Patch，避免每步重发全量 |
| 安全原则 | 副作用工具执行前应取得用户同意；模型输出是不可信输入；流式内容不得当可执行标记渲染 |

**抄什么**

- `parentRunId` + `subagentRunId` → 工作流调用栈、会议室多角色归属，都靠这两个字段。我们现在完全没有。
- 但要注意语义差别：AG-UI 的 `parentRunId` 是「同一 thread 内发起一个独立子 run」，偏**分支 / 时间旅行**。我们还要表达「重新生成」和「恢复被中断的 run」，三种关系不能全塞进一个字段 —— 恢复用 `resumeOf` 单独表达，别复用 `parentRunId`。
- `interrupt` 作为终态 → 会议室的提问卡、工作流的「等人确认」，都应该是 `outcome: interrupt`，而不是错误或挂起。
- `STATE_SNAPSHOT` / `STATE_DELTA` → 会议席位、任务树、待办列表的同步。现在每个事件都是自包含的，状态一复杂就会重复传输。

**不抄**：8 大事件族的全集、Protobuf 传输、middleware 处理模型。我们不是在做通用协议，只借三个设计。

## 2. OpenHands：事件溯源 + 无状态 step

**它解决什么**：让 agent 的每一步都可记录、可回放、可中断、可审计。

**关键机制**

- `EventStream` 是 append-only 日志，**所有组件都是它的订阅者**（AgentController / Runtime / Server / Memory），组件之间不直接调用。
- 事件带 `id`、`timestamp`、`source`（`AGENT` / `USER` / `ENVIRONMENT`）、`cause`（把 observation 指回触发它的 action）、`tool_call_metadata`。
- **Action / Observation 严格成对**：`CmdRunAction` ↔ `CmdOutputObservation`，`FileEditAction` ↔ 文件观察。模型发意图，环境回观察。
- `source` 与「LLM role」是两回事：工具结果 `source=environment` 但 `role=tool`；框架注入的合成消息可以 `source=environment` 而 `role=user`。
- Agent 是**无状态**的：`step()` 读事件历史 → 产出新事件，不在内存里攒状态。所以每步原子、可暂停。
- 上下文压缩本身也是事件（`CondensationRequest` / `Condensation`），压缩了什么、摘要是什么，都留在日志里。
- `StuckDetector` 检测原地打转；`AgentController` 有状态机（`INIT → RUNNING → AWAITING_USER_INPUT / FINISHED / ERROR / STOPPED`）和预算（最大迭代、最大成本）。
- 执行环境抽象成 `Runtime`：Docker / Remote / Local / K8s / CLI 五种实现，宿主侧 `ActionExecutionClient` 通过 HTTP 跟沙箱里的 `ActionExecutionServer` 说话 —— **本地和远程用的是同一套 action 协议**。

**抄什么**

- `tool.call` 拆成 `tool.call`（意图）+ `tool.result`（观察）。我们现在合成一个事件，界面没法显示「执行中」，也没法在失败时保留调用参数。
- `cause` 字段：出问题时能回答「这条观察是哪次调用导致的」。排查成本直接降一半。
- 压缩发事件 → 我们加 `context.compacted`，并在过程里留一行。否则用户会以为模型突然失忆。
- `StuckDetector`：同一工具、同一参数连续 3 次 → 强制中断并上报。工具循环上线第一天就会需要它。
- Runtime 抽象的形态：本地实现和远程实现共享同一套调用协议，只是传输不同。这正是我们 `WorkspaceFS` 该有的样子。
- **密钥在持久化前擦除**：OpenHands 把事件写进 FileStore 之前会先 scrub secret。我们所有出站错误、日志、事件都该过同一层（`sk-*` → `sk-***`），而不是靠「记得别打日志」。

**不抄**：Docker 沙箱。本地优先场景下路径监狱 + 确认机制够用；等真要跑不可信代码再引入。

## 3. Magentic-One：双层账本

**它解决什么**：多 agent 长任务里，「谁下一步干什么」和「是不是在原地打转」。

**关键机制**

- **外循环 · task ledger**：开工前先写账本 —— 已知事实、待查事实、待推导事实、educated guesses（有把握的猜测，带不确定性标注）。然后据此排一份计划，把步骤分给各 agent。
- **内循环 · progress ledger**：每步问五个问题 —— 任务完成了吗？团队在原地打转吗？有实质进展吗？下一个该谁说话？给他什么指令？
- **停滞计数器**：检测到循环或无进展就 +1；超过阈值（实验里 ≤2）就跳出内循环，做一次反思（哪里错了、学到什么、下次怎么改），更新账本、重排计划，再进内循环。
- 重排计划时**强制清空所有 agent 的上下文**，避免带着旧思路打转。

**抄什么**

- 账本结构直接进 `TaskSpec` 的运行时态：`ledger: { facts, unknowns, plan, attempts }`。
- 停滞计数进预算系统：连续 3 次子任务没有新增产物 → 不是重试同一个 prompt，而是**换策略或上报**。我们文档里写的「无进展检测」只有一句话，这里才有可执行的定义。
- 会议室的主持人 = progress ledger 的五问；工作流的 dispatcher = task ledger。**两者可以共用一份 Ledger 实现**，这是阶段二和阶段三之间最划算的复用点。

**不抄**：全自动重规划。成本和不可预测性都高，我们只要结构和计数。

## 4. Aider：repo map 与上下文选择

**它解决什么**：大仓库里，怎么把「此刻相关的那千分之几」放进有限的上下文。

**关键机制**

- tree-sitter 解析全仓，抽符号（定义 / 引用），建**文件级依赖图**（A 引用 B 的符号 → 一条边）。
- 在图上跑 **Personalized PageRank**，个性化种子来自「对话里提到的文件和标识符」。
- 一堆调过的启发式权重：对话提到的标识符 ×10；引用方在已加入对话的文件里，该边 ×50；snake/camel 且长度 ≥8 ×10（真 API 名而非局部变量）；下划线开头（私有）×0.1；被 >5 个文件重名的符号 ×0.1；引用次数按 `sqrt(n)` 缩放抑制高频噪声。
- 按 token 预算装填（默认 1k），只放**签名，不放函数体**；没加任何文件时自动扩大地图。
- AST 结果用 SQLite 缓存。

**抄什么**

- 核心思想：**地图常驻（小），细节按需展开（大）**。地图让模型知道「仓库里有什么、谁在用谁」，足以避免重复造轮子；真要细看再调工具。
- 权重思路可以简化借用：最近改动过的文件、对话里提到过的名字、被引用最多的符号，优先。
- 但**不要一上来就上 tree-sitter**。我们的工作区不只是代码。第一阶段做「文件树 + 大纲（Markdown 标题 / 顶层符号正则）+ 最近改动」，够用且没有依赖。

**不抄**：完整 PageRank 实现、SQLite AST 缓存。等真的有几十万行的仓库再说。

## 5. LangGraph：interrupt 与 checkpoint

**它解决什么**：长流程里「停下来等人」和「进程挂了怎么续」。

**关键机制**

- `thread_id` 是状态槽：同一个 id 反复 invoke 是连续状态，换 id 就是新会话。
- `interrupt(payload)` 暂停并落检查点；`Command(resume=value)` 恢复，`resume` 的值就是 `interrupt()` 的返回值。
- **坑：恢复时被中断的节点会从头重跑**，`interrupt()` 之前的代码会再执行一遍。所以那里的副作用必须幂等，否则会重复发邮件、重复扣款。
- 生产实践（社区总结）：fencing token 防僵尸 worker、`hitl_token` 一次性消费、幂等键、租户隔离、暂停时把大对象从 state 里剥离、SSE 用 `Last-Event-ID` 补放。

**抄什么**

- 纪律写进 `ORCHESTRATION.md`：**副作用必须放在 interrupt 之后，或者带幂等键**。我们的 dispatcher 一定会踩这个坑。
- 「把问用户建模成状态机迁移（`running → waiting_input → running`），而不是内存里挂一个回调」—— 和 AG-UI 的 `interrupt` 是同一个结论，两边互相印证。
- SSE 补放：`seq` 必须写进 `id:` 字段，浏览器才会在重连时发 `Last-Event-ID`。但 `EventSource` 不能带自定义请求头，线上要鉴权就得用 `fetch` 自己解析 SSE、自己写重连 —— 别指望它省掉重连逻辑。

**不抄**：图 DSL。我们的画布本身就是图，不需要再套一层。

## 6. n8n：执行引擎

**它解决什么**：把「画布上的图」变成可执行、可恢复、可扩展的运行。

**关键机制**

- 主循环是**栈式图遍历**：`while (nodeExecutionStack.length) { pop; if (aborted) break; ... }`。
- **执行数据自包含**：一次执行需要的全部信息（节点、连线、输入、运行态）序列化成一个 `IWorkflowExecutionDataProcess`。本地模式和队列模式跑的是**同一个 `processRunExecutionData()`**，区别只是要不要过一遍消息队列。
- 生命周期钩子 `ExecutionLifecycleHooks`：节点前后、工作流前后、恢复、响应等时机广播，数据库写入和 websocket 推送都靠订阅，不直接耦合引擎。
- 支持**局部执行**：从任意节点重放 / 回补。
- 前端只负责画，后端只负责跑；可以完全绕过 UI，用 JSON 导入工作流。

**抄什么**

- 「执行数据自包含」这条对我们是最有价值的：工作流阶段，`FlowState` 要能序列化成一份 `WorkflowRun`，执行器**只读这份 JSON，不读 React state**。这样本地和线上是同一套执行器。
- 生命周期钩子显式列出来（`run.before` / `node.before` / `node.after` / `run.after` / `resume`），事件发射点就不会散落在各处。
- 局部执行（从某节点重放）成本很低，调试体验提升很大，值得排进阶段三。

**不抄**：250 万行的体量、`paired item` 那套多数据项语义。我们的节点是一对一。

## 7. OpenAI Agents SDK：把「换 agent」建模成工具

**它解决什么**：多 agent 之间的控制权转移，不发明新协议。

**关键机制**

- `Agent` 是**纯配置**（指令、工具、护栏、可移交目标），不持有运行状态；`Runner` 无状态，所以同一个 Agent 实例可以并发复用。
- **Handoff 是一个特殊命名的工具** `transfer_to_B`：模型调它，Runner 在工具执行前截胡，把控制权切给 B，历史随行。模型看到的只是普通 function calling。
- Guardrail 分输入 / 输出 / 工具三层，可并行也可阻塞。
- Sessions 可插拔（内存 / SQLAlchemy / Redis / 加密）。
- Tracing 走 OpenTelemetry。

**抄什么**

- **「换角色」可以是一次工具调用**。会议室的「把话筒交给评审员」适合用 handoff 建模 —— 控制权交给平级，历史随行。
- 但**工作流的「回派给上级」不是 handoff**：那是「我这一层做完了，把结果交给 `parentId`」，控制权不是转给平级，而是结束当前任务、由父节点验收后再决定下一步。用 handoff 表达会让「验收」这一步凭空消失。这条路由调度器按 `parentId` 完成。
- `TaskSpec` 必须自包含（我们已经做到了），这是无状态复用的前提。
- 事件里带 `traceId` 是免费的，现在留字段，以后接 OTel 不用改结构。

**不抄**：Guardrail 三层体系。我们先在工具层做路径监狱和确认，够了。

## 8. Temporal：durable execution 的两条纪律

**它解决什么**：进程挂了、机器重启了，长任务还能从断点继续，且副作用不重复。

**关键机制**

- 事件溯源 + **确定性重放**：工作流代码必须是确定性的，不能直接读时钟、取随机数、发请求。
- 所有非确定性操作封装成 Activity，结果**落日志**；重放时直接取缓存结果，不重跑。
- 所以「节点从头重跑」在 Temporal 里不炸 —— 因为 Activity 的结果被缓存了。

**抄什么**

- 两条纪律现在就该写进 `ORCHESTRATION.md`：
  1. 编排逻辑（dispatcher）必须确定性，不能在里面直接 `Date.now()`、随机数、发请求；
  2. 所有副作用封装成「结果可缓存的活动」，重放时读缓存。**前提是完成记录已经落盘**：外部动作成功但记录丢失时，重放仍会再执行一次，所以幂等键不能省。
- 这两条写下来是一页纸，重构起来是一个月。

**不抄**：Temporal 全家桶。本地单机不需要集群、不需要 worker 池。

## 9. 我们的设计 vs 业界

| 我们的决定 | 业界对应 | 判定 |
| --- | --- | --- |
| 事件流是唯一真相，UI 只消费事件 | OpenHands EventStream、AG-UI | ✅ 同构 |
| 起跑与订阅分离，事件带 `seq` | AG-UI `runId` + SSE `Last-Event-ID`、n8n 自包含执行数据 | ✅ 同构，补标准头 |
| 执行环境抽象成 `WorkspaceFS` 端口 | OpenHands `Runtime`（Docker/Remote/Local/K8s） | ✅ 同构 |
| 端口 + 适配器，本地/线上换实现 | 全部项目（FileStore、Runtime、Session、Checkpointer） | ✅ 同构 |
| `tool.call` 一个事件带结果 | OpenHands Action/Observation 成对 | ❌ 要拆 |
| 失败用 `run.failed`，等人靠挂起 | AG-UI `outcome: interrupt`、LangGraph `interrupt()` | ❌ 要改终态 |
| 上下文「截断 + 摘要」 | Aider repo map（选信息） | ❌ 策略反了 |
| 「无进展检测」一句话 | Magentic-One progress ledger + 停滞计数 | ❌ 缺结构 |
| 无 `parentRunId` / `subagentRunId` | AG-UI 血缘字段 | ❌ 缺字段 |
| 无状态增量同步 | AG-UI `STATE_SNAPSHOT` / `STATE_DELTA` | ❌ 缺机制 |

## 10. 必须改的 8 条（按里程碑挂）

| # | 改动 | 挂在哪 | 成本 |
| --- | --- | --- | --- |
| 1 | 事件加信封：`seq` / `ts` / `runId` / `parentRunId?` / `subagentRunId?` / `cause?` | M1（线协议） | 小 |
| 2 | `tool.call` 拆成 `tool.call` + `tool.result` | M1（协议）/ M4（实现） | 小 |
| 3 | `interrupt` 作为正常终态（`outcome: success \| interrupt`），恢复用新 run | M1 / M6 | 中 |
| 4 | `STATE_SNAPSHOT` / `STATE_DELTA`（JSON Patch）用于会议席位与任务树 | M6 / M7 | 中 |
| 5 | `context.compacted` 事件 + 过程里留一行 | M5 | 小 |
| 6 | `StuckDetector`：同工具同参数 3 次 → 中断上报 | M4 | 小 |
| 7 | 上下文策略改为「地图常驻 + 工具展开」，先做文件树/大纲/最近改动 | M5 | 中 |
| 8 | 写进 `ORCHESTRATION.md`：dispatcher 确定性 + 副作用幂等 + 恢复重跑纪律 | 文档，立即 | 小 |

前 3 条是**协议层**，现在改是改类型定义，M6 之后改是改所有消费方。第 8 条是纯文档，但不写下来一定会踩。

## 11. 明确不借鉴

- **AG-UI 全量协议**：8 大事件族、Protobuf、middleware —— 我们不是在做通用协议。
- **OpenHands 的 Docker 沙箱**：本地优先场景过重。要跑不可信代码时再引入。
- **Magentic-One 的全自动重规划**：成本高、不可预测，只要结构和计数。
- **Temporal 全家桶**：单机不需要集群，但纪律要抄。
- **n8n 的多数据项语义**：我们的节点一对一，不需要 `paired item`。
- **LangGraph 的图 DSL**：画布本身就是图。

## 参考

- AG-UI 事件与规范：https://docs.ag-ui.com/concepts/events 、https://docs.ag-ui.com/spec/1.0
- OpenHands Agent / Events 架构：https://docs.openhands.dev/sdk/arch/agent 、https://docs.openhands.dev/sdk/arch/events
- Magentic-One 论文：https://www.microsoft.com/en-us/research/wp-content/uploads/2024/11/Magentic-One.pdf
- Aider repo map：https://www.aider.chat/docs/repomap.html
- LangGraph human-in-the-loop：https://langchain-ai.github.io/langgraph/concepts/human_in_the_loop/
- n8n 执行引擎：https://opendeep.wiki/n8n-io/n8n/3.2-execution-engine
- OpenAI Agents SDK：https://openai.github.io/openai-agents-python/
- Durable execution for AI agents：https://agtnyc.com/newsletter/papers/durable-execution-for-ai-agents.pdf
