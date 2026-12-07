# 路线图：三步走（对话 → 会议室 → 工作流）

> 2026-12-07 制定。前置已完成：UI 壳子、`src/runtime/`（契约 / runStore / 事件投影 / mock 适配器）、`docs/ORCHESTRATION.md` 的编排语义。
>
> 一条总原则：**先定端口，再填实现**。本地和线上的差别必须收敛在少数几个实现类里，上层代码一行不改。

## 0. 为什么是这个顺序

三个阶段不是并列的三个功能，而是**层层叠加**：

```
工作流   调度器、调用栈、预算与回传      ← 最薄，主要是编排
会议室   多角色、收敛、提问            ← 中等，主要是协议
基础对话 流式、工具、上下文、持久化、中断  ← 最厚，全部底座都在这里
────────────────────────────────
端口层   ModelClient · Tool · WorkspaceFS · Store · Transport
```

- 对话阶段把**事件通道、工具执行、上下文预算、运行持久化、取消语义**全部做实；
- 会议室只是「多个 agent 轮流用同一个通道说话 + 一个主持人判断收敛」；
- 工作流只是「把画布结构翻译成任务树，交给调度器递归跑」。

所以阶段一做完，阶段二三主要是**编排差异**，不是重新造轮子。反过来先做会议室，等于把底座抄两遍。

## 1. 阶段一：基础对话

这是唯一一个「必须一次做对」的阶段。下面 7 块按依赖顺序排，1.1–1.4 是关键路径。

### 1.1 本地服务骨架

**做什么**

- 新建 `server/`，Node + TypeScript，`tsx` 直跑，生产用 `tsc` 编译。
- 路由：`/api/health`、`/api/providers`、`/api/runs`（起跑）、`/api/runs/:id/events`（SSE）、`/api/runs/:id/cancel`。
- Vite `server.proxy` 把 `/api` 转发到 `127.0.0.1:8787`，前端代码里只写相对路径 `/api/...`。
- 密钥只从 `server/.env` 读，`.env` 进 `.gitignore`；`/api/providers` 只回 `keyConfigured: boolean`，永不回密钥。
- **线协议先定**（照抄 AG-UI / OpenHands 的三个设计，详见 `docs/PRIOR-ART.md` 第 10 节）：
  事件信封带 `seq` / `ts` / `runId` / `parentRunId` / `subagentRunId` / `cause`；
  工具拆成 `tool.call`（意图）与 `tool.result`（观察）；
  `interrupt` 是正常终态（`outcome: success | interrupt`），恢复靠新 run，不是内存回调。

**为什么把「起跑」和「订阅事件」拆成两个接口**

刷新页面后定时器没了，但服务端的 run 还在跑。拆开之后客户端可以带着 `from=<seq>` 重新订阅，接着看结果 —— 这是「刷新不卡」的正解，也是线上多端查看的同一套机制。如果合成一个请求，这个能力以后要重做。

**验收**：`npm run dev:all` 同时起前端和本地服务；`curl /api/health` 通；`/api/providers` 里看不到任何密钥；`dist/` 打包产物里 grep 不到 key。

### 1.1.1 密钥与 Provider 配置（服务端持有）

**决策**

- 默认 provider 是 **DeepSeek**，默认模型 `deepseek-chat`，`deepseek-reasoner` 作为可选项。
- **Provider 配置和密钥都由服务端持有，客户端只读。** 理由有三：真正发请求的是服务端；密钥不能下发到浏览器；线上阶段如果让客户端传 URL，等于给服务端开了一个 SSRF 入口。

**存哪**

- 位置优先级：`SAGENT_DATA_DIR` > `<repo>/.data`（开发）> 打包后 `%APPDATA%\sagent`（Windows）/ `~/.sagent`（macOS、Linux）。
- 不放 `server/.env`：那个文件是给人手改的，程序回写会破坏注释和格式；而密钥必须能被界面写入。
- 权限：POSIX 上文件 `0600`、目录 `0700`；Windows 上 `chmod` 语义有限，靠用户目录 ACL 兜底。**明文存储**，真正的加密（DPAPI / Keychain / `safeStorage`）留到 Electron 阶段，现在做只是给自己一个安全错觉。

**优先级**

```
process.env.DEEPSEEK_API_KEY  >  config.json 里的 key  >  未配置
```

环境变量优先，方便 CI 和临时覆盖；界面上要如实显示密钥来自哪里，否则用户会困惑「我明明改了怎么没生效」。

**接口**

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/providers` | 列表，含 `keyConfigured` / `keySource: 'env' \| 'config' \| null` / `keyHint: '••••1a2b'`，**不含密钥** |
| `PUT` | `/api/providers/:id` | 改 name / url / models / defaultModel |
| `PUT` | `/api/providers/:id/secret` | 写入密钥 `{ key }`，返回新的状态 |
| `DELETE` | `/api/providers/:id/secret` | 清除密钥 |
| `POST` | `/api/providers/:id/test` | 用最小请求验证密钥可用，返回 `{ ok, latencyMs, error? }` |

「测试连接」这个端点值得单独做：用户填完 key 立刻知道对不对，而不是发第一条消息才吃一个 401。

**界面（就是截图那个位置）**

卡片右上角的铅笔点开，编辑面板里补三样：

- 密钥输入框，`type=password`，占位符「已配置，留空则不修改」；
- 状态行：「已配置 · 来自设置」/「已配置 · 来自环境变量（此处不可改）」/「未配置」；
- 「测试连接」按钮 + 「清除密钥」（二次确认）。

卡片上的 `DEEPSEEK_API_KEY` 徽标改成状态徽标；环境变量名留在详情里，让用户知道可以怎么覆盖。

未配置时，输入区上方给一条可点的提示「DeepSeek 未配置密钥 → 去设置」，直达 `openSettings('api')`，而不是让人发出去才报错。

**安全约束**

- 密钥永不出现在：`/api/providers` 响应、SSE 事件、日志、错误信息、`dist/` 产物。
- 所有出站错误在落日志前做一次 scrub：`sk-[A-Za-z0-9]{16,}` → `sk-***`（抄 OpenHands 的「持久化前擦除密钥」）。
- **运行请求只传 `providerId` + `model`**：服务端按 id 解析地址与密钥，并校验 `model` 属于该 provider 的 `models` 列表 —— 防止「拿 A 家的密钥去请求 B 家的地址」。设置页仍然可以编辑地址，但编辑的是服务端配置，运行请求里永远不出现 URL。
- **地址变更的信任边界**：既然 `PUT /api/providers/:id` 能改 `url`，服务端又拿着密钥去请求它，就必须有三道闸 ——
  1. 只允许 `https`；
  2. **出站校验发生在连接时，不是保存时**：DNS 可以在保存之后变（DNS rebinding），所以每次真正发请求前都要解析并检查实际连接用的 IP，拒绝私网 / 回环 / 链路本地 / 保留地址；每一跳重定向都要重新校验，或者干脆禁止跨主机重定向；
  3. **密钥与 host 绑定**：改了 host，旧密钥自动失效，必须重新填写。否则等于「改个地址就把密钥发到我控制的服务器」。
- **「测试连接」和正式请求共用同一个出站校验器**，不允许测试走一条宽松路径 —— 否则测试通过、正式请求被拦，或者反过来更糟。
- `PUT secret` 只接受来自 `127.0.0.1` 的请求；线上阶段由鉴权中间件接管。
- 前端不把密钥写进 localStorage、不放进任何全局状态。

**验收**

- 填错 key → 点「测试连接」立刻报「密钥无效」，不是发消息才报错。
- 填对 → 卡片显示「已配置 · 来自设置」。
- `curl /api/providers` 看不到 key；`dist/assets/*.js` grep 不到 `sk-`。
- 清除 key 后再发消息 → 输入区提示去配置，而不是静默失败。

### 1.2 存储分层（Store 端口）

**做什么**

- 定义 `Store` 端口：`loadApp()` / `saveWorkspaces()` / `saveConversation()` / `saveRun()`，全部 `async`。
- 现在实现 `LocalStore`（localStorage，内部仍是整块 JSON），行为与今天一致。
- `App.tsx` 的 7 个 `useEffect(saveJson)` 收敛成一次 `store.save*` 调用。
- **Provider 与密钥不进 `Store`**：它们归服务端（见 1.1.1），客户端只读。`sagent-providers` 这个 localStorage 键在迁移时删掉。

**为什么现在就 async**

线上存储必然是网络请求。如果现在写成同步，接线上那天要把所有调用点改成 `await`，等于重写状态层。async 现在几乎零成本。

**验收**：把 `LocalStore` 换成内存实现，界面功能不变（证明端口是干净的）。

### 1.3 模型客户端（服务端）

**做什么**

- `ModelClient` 端口：`stream(request, signal): AsyncIterable<ModelChunk>`。
- `OpenAICompatClient`：DeepSeek / OpenAI / 任何 OpenAI 兼容端点共用一份实现（SSE 解析、增量 delta、tool_calls 拼装、usage 统计）。
- 默认 `deepseek` + `deepseek-chat`；baseURL 和密钥都从服务端配置读（见 1.1.1），**不由客户端传入**。
- 错误映射成稳定错误码：`auth` / `rate_limit` / `context_overflow` / `timeout` / `upstream`，每个带 `retryable`。

**验收**：一条消息能逐字流式显示；401 与 429 在界面上给出不同且可操作的提示；Ctrl+C 级别的中断能让上游请求真的断开。

### 1.4 工具层（先只读）

**做什么**

- `Tool` 端口：`{ name, description, parameters, run(args, ctx) }`，`ctx` 含 `workspaceDir`、`signal`、`emit`、`access`。
- 只读工具：`list_dir` / `read_file` / `grep` / `glob` / `stat`。
- **路径监狱**：所有路径 `path.resolve` 后必须仍在 `workspaceDir` 内，拒绝 `..`、绝对路径、符号链接逃逸。
- 工具循环：模型返回 `tool_calls` → 执行 → 结果回灌 → 继续，受 `maxSteps` 约束。
- 每次工具调用发 `tool.call` 事件，界面现有的灰字行直接能用。

**为什么先只读**：写文件 + 跑命令需要确认机制和命令白名单，是独立的一块工作量。只读已经能验证「模型 → 工具 → 结果 → 继续」这条主循环，风险最低。

**验收**：让 agent 在 `src/` 里找一处具体实现并给出文件行号，结果可人工核对；构造 `../../etc/passwd` 的调用被拒绝并有明确错误。

### 1.5 上下文与预算

**做什么**

- 系统提示组装：角色描述 + 工作区路径 + 工具清单 + 行为约束，分块拼装而不是一坨模板字符串。
- 上下文选择：**地图常驻（文件树 + 大纲 + 最近改动）+ 工具按需展开**，而不是简单截断。
  先做轻量版，不上 tree-sitter；等真遇到几十万行的仓库再考虑符号级索引。
- 超出预算时才压缩，且压缩要发 `context.compacted` 事件并在过程里留一行 —— 否则用户会以为模型突然失忆。
- 预算：`maxSteps` / `maxTokens` / `maxWallClockMs`，由服务端强制。
- 中断贯穿：客户端 `cancel` → 服务端 `AbortController` → 上游 fetch 与工具执行同时收到信号。

**验收**：长对话不爆上下文；预算耗尽时返回 `partial` 而不是硬失败；停止后 1 秒内不再有新事件。

### 1.6 附件（可后置）

上传落到 `<workspace>/.sagent/uploads/`，消息里只存引用；是否送多模态由 provider 能力决定。

### 1.7 界面补齐

- 错误态：每种错误码对应一句人话 + 一个动作（去配置 / 稍后重试 / 缩小范围）。
- 首次使用引导：没配密钥时，输入区上方给一条明确提示，而不是发出去才报错。
- 运行态：进度行、耗时、停止按钮接真（UI 已有）。
- 重试 / 重新生成：接真 run，不再是演示回放。

**阶段一完成标志**：在一个真实目录里，agent 能读文件、搜代码、给出带行号的结论；停止真的中断；刷新页面 run 继续且能看到后续事件；打包产物里没有密钥。

## 2. 阶段二：会议室

> 状态：**已完成**（2026-12-07）。服务端 `server/meeting/`（`prompts` 话术与解析 / `registry` 事件与存储 / `drive` 状态机）；
> 客户端 `src/runtime/meeting.ts`（SSE 客户端）、`src/runtime/meetingState.ts`（事件投影）、`src/hooks/useMeeting.ts`（生命周期）。
> 断言 25 条：`tests/meeting.test.mjs`（解析）+ `tests/meeting-drive.test.mjs`（状态机）+ `tests/meeting-store.test.mjs`（持久化）。
>
> 对标开源后补的四项（2026-12-07）：主持人温度 0.2、禁止连续同一人发言、开场独立作答（每个座位第一次看不到别人）、token 预算终止。

复用阶段一的全部底座，新增的只有「多角色协议」。

- **会议状态机**（服务端）：议题 → 开场 → 逐个发言 → 主持人提问（`task.blocked`）→ 收敛 → 结论。
- **每个发言 = 一次 run**：输入是「议题 + 前面发言的摘要 + 自己的角色设定」，输出是发言内容 + 一个「是否有新信息」的判断。
- **主持人是一个特殊 agent**：决定下一个发言者、判断是否收敛、生成结论。收敛条件要可核对（比如「连续两人没有新增论据」）。
- **先串行**：并发发言读起来像吵架，且难以复现。串行跑通后再加「并行发言 + 汇总」。
- **协议扩展**：在 `RunEvent` 之外加会议级事件（`meeting.round` / `seat.spoke` / `meeting.concluded`），走同一条 SSE 通道，用 `kind` 区分。
- **界面**：`MeetingView` 从「按脚本推进」改成「消费服务端事件」；现有提问卡、逐字结论、导出纪要都保留。

**验收**：给定一个真议题，4 个角色产出互不重复的观点，主持人能判断收敛并给结论；中途停止不丢已发言；刷新后能接着开。

## 3. 阶段三：工作流

> 状态：**执行链路已完成**（2026-12-07）。`shared/flow.ts`（`validateFlow` + `planFlow`，两端共用）、
> `server/workflow.ts`（按波次执行 + 汇聚 + 回环）、`src/runtime/workflow.ts` + `workflowState.ts`（客户端与投影）。
> 断言 17 条：`tests/flow-validate.test.mjs`（11）+ `tests/workflow.test.mjs`（6）。
> 待办：断点续跑（checkpoint 落盘）、调用栈的层级缩进。

- **画布 → 任务树**：`FlowBlock` 映射成 `TaskSpec`，两种关系要分开（详见 `ORCHESTRATION.md` 6.1）：
  - **派发归属** `parentId`（唯一）：往左的返回边指向谁，谁就是父；普通出边的父是当前节点。
  - **执行依赖** `dependsOn`（可多条）：普通入边。多入边汇聚时 `parentId` 是共同的那个派发者，节点只跑一次。
  - 首版只支持「同一父节点下的 `all` 汇聚」；跨父节点汇聚在 `validateFlow` 里直接判非法，启动前报错。
- **结构校验**：补 `validateFlow`（环检测、孤立节点、缺起点、返回边不成对），启动前就报错，而不是跑到一半卡住。
- **调度器** `runDispatcher`：按 `docs/ORCHESTRATION.md` 实现预算、join 语义、返回包校验、失败矩阵。
- **调用栈 UI**：`主任务 › 拆解 › 执行组 · 第 2/4 项`，替代现在的「按波次点亮」。
- **断点续跑**：每完成一个子任务落一次 checkpoint。

**验收**：公司式模板（11 块）能真跑完；某节点失败能按矩阵重试 / 上报；`maxTotalDispatches` 触发时正确返回 `partial`。

## 3.5 从开源项目借来的 8 条

调研了 AG-UI、OpenHands、Magentic-One、Aider、LangGraph、n8n、OpenAI Agents SDK、Temporal，完整对照见 `docs/PRIOR-ART.md`。落到里程碑上的改动：

| # | 改动 | 挂在哪 | 成本 |
| --- | --- | --- | --- |
| 1 | 事件信封：`seq` / `ts` / `runId` / `parentRunId` / `subagentRunId` / `cause` | M1 | 小 |
| 2 | `tool.call` 拆成 `tool.call` + `tool.result` | M1 / M4 | 小 |
| 3 | `interrupt` 作为正常终态，恢复用新 run | M1 / M6 | 中 |
| 4 | `STATE_SNAPSHOT` / `STATE_DELTA`（JSON Patch）同步席位与任务树 | M6 / M7 | 中 |
| 5 | `context.compacted` 事件 | M5 | 小 |
| 6 | `StuckDetector`：同工具同参数 3 次 → 中断上报 | M4 | 小 |
| 7 | 上下文改为「地图常驻 + 工具展开」 | M5 | 中 |
| 8 | 文档写死：dispatcher 确定性、副作用幂等、恢复会重跑 | 立即 | 小 |

前 3 条是协议层，现在改是改类型定义，M6 之后改是改所有消费方。

## 4. 端口清单（「接口留好」的具体落点）

| 端口 | 位置 | 现在 | 以后（线上） |
| --- | --- | --- | --- |
| `RunTransport` | 客户端 `runtime/transport.ts` | fetch + SSE 打本地服务 | 同一份实现，只换 `baseURL` |
| `AgentAdapter` | 客户端 `runtime/contracts.ts` | mock | 不需要了（真实链路走 transport） |
| `Store` | 客户端 `runtime/store.ts` | localStorage | HTTP API，资源级增量同步 |
| `ModelClient` | 服务端 `model/` | OpenAI 兼容 | 多 provider、自建、路由与降级 |
| `Tool` | 服务端 `tools/` | 只读 FS | 写 / 命令 / 检索 / 远程 MCP |
| `WorkspaceFS` | 服务端 `fs/` | 本地磁盘 + 路径监狱 | 云端对象存储 / 容器卷 |
| `ProviderConfig` | 服务端 `config/` | `config.json` + 环境变量 | 数据库 + 密钥管理服务（KMS） |
| `Auth` | 服务端中间件 | 空实现（放行） | 令牌校验，`accountId` 注入 |

关键点：**客户端只认 `RunTransport` 和 `Store` 两个端口**。换线上 = 换服务部署 + 换服务端的 `WorkspaceFS`/`Store` 实现，前端只改一个 `baseURL`。

## 5. 线协议草案

```ts
// shared/protocol.ts —— 客户端与服务端共用，唯一真相
export type RunRequest = {
  protocol: 1
  runId: string
  threadId: string                 // 会话 / 工作流实例，跨多次 run 连续
  parentRunId?: string             // 血缘：重新生成、分支、子任务
  workspaceId: string
  conversationId: string
  roleId: string
  providerId: string               // 服务端按 id 解析 baseUrl 与密钥，客户端不传 URL
  model: string
  goal: string
  history: { role: 'user' | 'assistant'; text: string }[]
  resumeOf?: string                // 恢复：指向被中断的那个 run
  resume?: { interruptId: string; answer: string }[]   // 回答上一次的 interrupt
  attachments?: { id: string; name: string; kind: 'image' | 'file' }[]
  budget?: Partial<Budget>
}

// 所有事件共用的信封（AG-UI 的做法）
export type Envelope = {
  seq: number                      // 单调递增，断线重连用
  ts: number
  runId: string
  parentRunId?: string
  subagentRunId?: string           // 哪个子 agent 产生的，缺省属于父
  cause?: string                   // 本事件由哪条事件触发，tool.result 指回 tool.call
}

export type SseFrame =
  | { kind: 'run'; event: Envelope & RunEvent }
  | { kind: 'meeting'; event: Envelope & MeetingEvent }
  | { kind: 'state'; event: Envelope & { type: 'snapshot' | 'delta'; patch?: JsonPatch } }
  | { kind: 'error'; event: Envelope & { code: ErrorCode; message: string; retryable: boolean } }

// 一次运行的终态：中断不是失败
export type RunOutcome =
  | { type: 'success'; result: TaskResult }
  | { type: 'interrupt'; interrupts: Question[] }
  | { type: 'cancelled'; reason?: string }
  | { type: 'failed'; code: ErrorCode; message: string }

export type ErrorCode =
  | 'auth' | 'rate_limit' | 'context_overflow'
  | 'tool_denied' | 'timeout' | 'upstream' | 'cancelled'
```

- `seq` 的作用域是**单个 run**：每个 run 一条流，`seq` 在该 run 内从 1 单调递增。不用 thread 级序号——分支和重新生成会让它失去意义。
- SSE 必须把序号写进 `id: <seq>` 字段。只放在 JSON body 里，浏览器不会发 `Last-Event-ID`，补放就落空了。
- **补放**：`GET /api/runs/:id/events?from=<seq>` 返回所有 `seq > cursor` 的事件，按序推送；客户端按 `seq` 去重（重复投递是正常的）。
- **游标过期**：服务端只保留最近 N 条（或 T 分钟）。过期时返回 `409` + 快照的 `lastSeq`，客户端用 `GET /api/runs/:id` 拿快照重建界面，再从该 `lastSeq` 继续订阅。
- **历史切实时**：先补放到 `lastSeq`，再切实时；切换点用 `seq` 去重，避免窗口期漏事件或重复。
- **不要依赖 `EventSource`**：它不能带自定义请求头，线上要带 `Authorization` 就得用 `fetch` + `ReadableStream` 自己解析 SSE、自己写重连。本地开发可以先用它图省事，但别把它写进协议假设。
- `parentRunId` 让「重新生成」「分支」「子任务」共用一条血缘链，可回溯、可对比。
- `subagentRunId` 是工作流调用栈与会议发言归属的依据。
- `cause` 让 `tool.result` 指回 `tool.call`，出问题能追「谁导致的」。
- `interrupt` 走 `RunOutcome`，恢复用新的 `RunRequest` + `resume` 数组，不是挂起回调。
- `protocol: 1`：将来服务端可以拒绝过旧客户端，而不是靠猜。
- `workspaceId` 对服务端是**不透明字符串**，不假设格式 —— 本地由客户端生成，线上可以由服务端签发。
- 请求头预留 `Authorization`，本地实现里忽略。

## 6. 明确不做（避免摊子铺大）

- Electron 壳：打包问题，等 runtime 稳定后单独做。
- RAG / 向量检索：先用「文件树 + 大纲 + 最近改动」的地图顶住，不做嵌入。
- 多用户、权限、计费：`accountId` 先只做透传，不做鉴权。
- 密钥加密存储（DPAPI / Keychain / `safeStorage`）：现在明文 + 文件权限，等 Electron 阶段再上。
- 云端同步冲突：`Store` 端口先按「单端最后写入」设计。
- 移动端。

## 7. 风险与对策

| 风险 | 对策 |
| --- | --- |
| 工具路径逃逸 | `WorkspaceFS` 内做 resolve + 前缀校验，单测覆盖 `..`、绝对路径、软链 |
| 子任务「自称完成」混进结果 | `judge` 只看 `criteria` + `evidence`，不看 `status`；重试结果同样过 `judge`；核心场景用例先写 |
| 恢复后重复执行副作用 | 稳定操作 ID + intent/outcome 记录；查不到结果就停下问人，不盲目重试 |
| token 估算不准 | 字符数近似 + 硬上限兜底，超限先丢工具结果 |
| 刷新恢复做晚了要返工 | `seq` 与「起跑/订阅分离」在第一版就定死 |
| 会议室并发发言混乱 | 先串行，可复现优先 |
| 工作流递归停不下来 | 预算在调度器强制，不交给模型自觉 |
| 线上化时发现工具耦合本地路径 | 工具只认 `WorkspaceFS`，不直接 `import fs` |

## 8. 里程碑

| # | 交付 | 对应 |
| --- | --- | --- |
| M1 | 本地服务 + 相对路径代理 + 密钥读写（含「测试连接」与状态显示）+ **四种终态与 `seq` 游标** | 1.1 / 1.1.1 |
| M2 | `Store` 端口 + `LocalStore`，App 不再直接写 localStorage | 1.2 |
| M3 | 单 agent 真流式（无工具），停止可中断 | 1.3 |
| M4 | 只读工具 + 工具循环 + 路径监狱 + `StuckDetector` | 1.4 |
| M5 | 上下文地图 + 预算 + 错误态 + **同一 run 刷新补放** | 1.5 / 1.7 |
| M6 | 会议室串行版 + **一次持久化问答恢复** | 阶段二 |
| M7 | 调度器 + 调用栈 UI + **父节点拒收与逐级回传** | 阶段三 |
| M8 | **整棵任务树的崩溃恢复** + 失败矩阵 | 阶段三 |

恢复能力是逐步加码的：M1 只定终态和游标，M5 验同一 run 的补放，M6 验一次问答恢复，M7 验拒收与回传，M8 才扩到整棵树。**别把它全压到 M8**——越晚验，前面的假设越不可信。

M1–M3 是「能不能用」的分水岭；M4 之后才叫 agent。
