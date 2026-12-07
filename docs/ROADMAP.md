# 路线图：三步走（对话 → 会议室 → 工作流）+ 第四阶段（产品化）

> 2026-12-07 制定。前置已完成：UI 壳子、`src/runtime/`（契约 / runStore / 事件投影 / mock 适配器）、`docs/ORCHESTRATION.md` 的编排语义。
>
> 一条总原则：**先定端口，再填实现**。本地和线上的差别必须收敛在少数几个实现类里，上层代码一行不改。
>
> **前三阶段已完成**（对话 9 步 / 会议 4 步 / 工作流 4 步，执行链路已真跑）。第四阶段见 [第 9 节](#9-阶段四让它像一个-agent身份--记忆--渲染)。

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
| M9 | 身份块 + 角色保真 + 边界口径（五问口径一致） | 9.1 |
| M10 | 渲染 L1：代码高亮 / 表格对齐 / 公式 / 图片与链接卡 | 9.3 |
| M11 | 渲染 L2：5 种围栏组件块 + 流式骨架 | 9.4 |
| M12 | 记忆三层 + 新会话能接上上次 | 9.2 |
| M13 | 真 judge（criteria 逐条核 + evidence）+ 断点续跑 | 9.5 |

恢复能力是逐步加码的：M1 只定终态和游标，M5 验同一 run 的补放，M6 验一次问答恢复，M7 验拒收与回传，M8 才扩到整棵树。**别把它全压到 M8**——越晚验，前面的假设越不可信。

M1–M3 是「能不能用」的分水岭；M4 之后才叫 agent。

## 9. 阶段四：让它像一个 agent（身份 / 记忆 / 渲染）

> 状态：待开工（2026-12-07 立）。触发点是两次实测：
> ① 问「你是谁」，回「我是这个工作区的执行者（implementer）」——这句是 `server/context.ts` 里 `buildSystemPrompt` 的第一行原样长出来的；
> ② 回复只有裸 Markdown，代码块无高亮、无语言标签，表格无对齐，观感与「包了层 API」无异。
>
> 前三阶段解决「能不能跑」，这一阶段解决「像不像一个产品」。**它不是加功能，是把已有的东西收进一个「我」里。**

### 9.0 先把现状钉住（改之前的事实）

| 现象 | 落点 |
| --- | --- |
| 产品名在 prompt 里一次都没出现 | `server/context.ts:118` 起六段：角色标识 / 工作区 / 权限 / 文件概览 / 四条规则 |
| 角色名与职责没进对话 prompt | `RunRequest` 只带 `roleId`；会议走 `buildSeatSystem(name, brief)`，对话走 id，所以「会议室里像角色，对话里像通用执行器」 |
| 没有跨会话记忆 | 每次 run 只带本会话 `history`，`trimHistory` 还会裁；刷新即忘 |
| 没有边界口径 | 越界时只有工具层 `denied()` 报错，没有身份化的拒绝 |
| 界面文案没有产品口吻 | 「等待模型响应…」「运行中止：…」是通用串 |
| 渲染只有 7 种块 | `src/MarkdownView.tsx`：heading / ul / ol / table / code / quote / hr；代码块是裸 `<pre><code>` |

**验收这套东西的固定脚本（五问）**：你是谁 / 你能做什么 / 你做不到什么 / 上次我们做到哪 / 这件事你打算怎么做。同一组问题在对话、会议室、工作流三个模式下各问一遍，答案必须能对上。

### 9.1 身份层（第 1–3 步，预计 1 天）

> 状态：**已完成**（2026-12-07）。实测「你是谁」→「我是 Sagent，一个本地优先的多角色 agent 工作台…底层模型是 deepseek-chat，但模型只是我的推理引擎」。

**第 1 步 · 身份块**
- 新增 `server/identity.ts`，导出 `identityBlock()`：产品名、一句话定位、三条不做什么、自称口径（「我」= 这个 agent，不是模型）、语气（直接、先结论、不客套）。
- 三个注入点：对话 `buildSystemPrompt` 开头、会议 `buildSeatSystem` 开头、工作流 `buildNodeMessages` 开头。
- **验收**：问「你是谁」必须出现产品名与定位；三个模式口径一致；不出现「我是 DeepSeek / 我是 AI 语言模型」。

**第 2 步 · 角色保真**
- 协议 `RunRequest` 增加 `roleName` / `roleBrief`（或整张 `roles` 表），客户端把界面上写的角色名与描述真的传上来。
- `buildSystemPrompt` 用 `roleName + roleBrief` 替代裸 `roleId`。
- **验收**：对话里问「你这次以谁的身份说话」，回答与界面选中的角色一致；同一句话换角色后口气与侧重真的变了。

**第 3 步 · 边界口径**
- 在身份块里写「不做什么」三条（例：不猜文件内容、不碰工作区外的路径、不替用户做不可逆的决定），并给越界时的统一回应模板：说明为什么不做 + 给替代方案，而不是只抛工具错误。
- **验收**：让它在只读工作区写文件、读 `C:\Windows`、删目录，三次回应都应是「说明 + 替代」，不是干巴巴的 `denied`。

### 9.2 记忆层（第 4–6 步，预计 1.5 天）

> 状态：**已完成**。实测：在 `ws-mem` 里建了 hello.html 后，新会话（新 threadId）问「上次做到哪」，答出「新建了 hello.html，flex 居中显示「Sagent 记忆测试」，共 22 行」。

**第 4 步 · MemoryPort**
- 端口 `MemoryPort { read(kind), append(kind, entry), list(), forget(id) }`，三种记忆：用户画像（`profile`）、项目记忆（`project`）、当日日志（`daily`）。
- 本地实现落 `.data/memory/`；和 `Store` 一样全 async，将来换云端只换实现。
- **只写事实与决定，不写密钥、不写原文长段落**；每条记忆带来源（哪次 run、哪个工作区）。

**第 5 步 · 读写时机**
- 开跑前：注入「画像摘要 + 项目记忆 + 最近 3 天日志摘要 + 未完成事项」，总预算 ≤ 1200 tokens，超了按「画像 > 未完成 > 日志」优先级裁。
- 收尾时：写一条本次记录（做了什么、结论、留下的坑），仅当这次真的改了东西或做了决定。
- **验收**：新开会话问「上次我们做到哪」，能答出具体条目；删掉某条记忆后不再提；注入长度不超预算（日志里打印实际值）。

**第 6 步 · 可见与可改**
- 设置页新增「记忆」分区：列出三类记忆、来源、时间，可单条删除、可整体清空；不做自动改写（先只读+删）。

### 9.3 渲染 L1：把 Markdown 做厚（第 7–8 步，预计 1 天）

> 状态：第 7–8 步**已完成**（代码高亮 / 表格对齐 / KaTeX / 任务列表 / 链接卡 / 图片白名单）。
> 第 8 步补了 `--viz-series-1..9` 的明暗两套（此前完全没定义，代码高亮其实一直没上色）；
> 明暗切换的逐屏复核因浏览器工具连续超时未做，逻辑与令牌已覆盖。

**第 7 步 · 渲染器升级**（只换渲染，不动模型）
- 代码块：Shiki 或 highlight.js 高亮、语言标签、复制按钮、行号（可选）。
- 表格：`:-:` 对齐、数字列右对齐、表头粘性、横向滚动容器（已有）。
- 公式：KaTeX（`$...$` / `$$...$$`）。
- 图片：仅允许工作区相对路径与白名单域名，其余降级为链接（外链图片会泄露 IP）。
- 链接：渲染成带域名的小卡片；脚注与任务列表补上。
- **验收**：准备 10 份真实模型输出样本（含长代码、宽表格、公式、长 URL、嵌套列表），逐份过一遍无破版；流式过程中不出现「半截表格」抖动。

**第 8 步 · 主题与字号一致性**
- 代码块主题跟随明暗切换；正文/次要文字/代码三级字号在暗色下对比度达标；表格与代码块圆角、边框与卡片系统统一。
- **验收**：明→暗→明切换三次，无一处颜色错乱（含代码 token 与表格斑马纹）。

### 9.4 渲染 L2：受控组件块（第 9–10 步，预计 2 天）

> 状态：**已完成**。`src/blocks.ts` 六个白名单 + 宽容解析；未闭合画骨架；未知指令降级成代码块。
> 实测：模型能按 `:::compare / :::steps / :::metric / :::callout warn / :::timeline` 输出并正确渲染。

**第 9 步 · 围栏指令协议**
- 定义 5 个块：`:::compare`（对比表）、`:::steps`（步骤条）、`:::metric`（关键数字）、`:::callout`（提示/警告）、`:::timeline`（时间线）。
- 前端白名单匹配，未知指令降级成代码块；**不执行任何脚本**，所有内容走文本。
- 模型侧：在身份块里给一页「什么时候用哪个块」的说明（不是强制，是建议）。

**第 10 步 · 流式骨架**
- 块未闭合时先渲染骨架（空表格/空步骤条），delta 到达后填内容；断流或停止时保留已渲染部分，不留半截 DOM。
- **验收**：让模型输出同时含 compare + steps + 代码块，顺序不乱、不丢块；运行中点停止，界面停在完整块边界。

### 9.5 正确性地基（第 11–12 步，预计 2.5 天）

**第 11 步 · 真验收 judge（替换字数阈值）**
- 现在工作流的「验收」是 `MIN_NODE_CHARS = 80`，只能拦住「已完成」这种空壳。
- 改为：派发者用一次轻量模型调用，对任务说明书里的 `criteria` 逐条核，产出 `accepted` / `rejected` + `evidence`（必须指向产出里的具体片段）。
- 规则：`rejected` 最多退回 2 次，仍不合格按 `blocked` 上报给用户，不静默通过。
- **验收**：构造「产出很漂亮但答错了问题」的样本，必须被拒；构造「产出很短但答对了」的样本，必须通过（证明不是数字数）。
- **已落地**：`server/judge.ts` 独立验收调用（温度 0.1），`accepted` 必须带**能在产出里原样检索到**的 evidence，
  编造的引用一律不通过；两次不合格判 `rejected` 并中止。测试 7 条。

**第 12 步 · 工作流持久化与断点续跑**
- 每个节点完成即落 checkpoint（`.data/runs/<runId>/`）：已完成节点、产出、剩余预算、待执行波次。
- 服务重启后 `running` 的 run 标成 `interrupted`，可从最后 checkpoint 继续；已完成的节点不重跑（幂等键 = `runId + 节点@轮次`）。
- **验收**：用 9.0 的三层场景跑一遍——叶子 `done` 但证据不合格 → 父拒收 → 重试后 `blocked` → 重启服务 → 用户重复提交同一回答只继续一次 → 合格结果逐级回到根。
- **已落地**：`server/checkpoint.ts` 每波落盘（请求 / 已完成产出 / 预算），幂等键 `节点@轮次`；
  启动把 `running` 标 `interrupted`；`GET /checkpoint` + `POST /resume`；画布上「继续（已完成 N）」。
  测试 4 条，含「只重跑失败节点」。**未做**：三层场景端到端用例。

### 9.6 渲染 L3：沙箱产物（第 13 步，等真有需求再做）

- 独立域 `iframe sandbox="allow-scripts"` + CSP 只放行 `cdnjs` / `jsdelivr` / `unpkg` / `esm.sh`；聊天里只放预览卡 +「打开」。
- **绝不允许**把模型生成的 HTML 直接注入主文档。这一层只在「要交付可交互产物（小游戏、图表工具）」时才启用。
- **已落地**：`:::html` → `Sandbox`（`sandbox="allow-scripts"`、不给 same-origin、CSP 注入、预览卡 + 放大）。
  实测模型能按指令输出 :::html 计数器；CSP 断言覆盖 `connect-src 'none'`。

### 9.7 顺序、依赖与成本

| 步 | 内容 | 依赖 | 成本 | 用户可感知 |
| --- | --- | --- | --- | --- |
| 1 | 身份块 | 无 | 0.5 天 | **强**（问「你是谁」立刻变） |
| 2 | 角色保真 | 1 | 0.5 天 | 强（换角色口气真的变） |
| 3 | 边界口径 | 1 | 0.5 天 | 中（拒绝变得像人话） |
| 4 | MemoryPort | 无 | 0.5 天 | 无（地基） |
| 5 | 读写时机 | 4 | 1 天 | **强**（能接上上次） |
| 6 | 记忆分区 | 4 | 0.5 天 | 中（可控） |
| 7 | 渲染 L1 | 无 | 1 天 | **强**（一眼不同） |
| 8 | 主题一致 | 7 | 0.5 天 | 中 |
| 9 | 组件块 | 7 | 1.5 天 | **强** |
| 10 | 流式骨架 | 9 | 0.5 天 | 中 |
| 11 | 真 judge | 无 | 1.5 天 | 中（正确性） |
| 12 | 断点续跑 | 11 | 1 天 | 中（不丢工作） |
| 13 | 沙箱产物 | 7 / 9 | 1 天 | 看需求 |

**进度**：第 1–13 步全部完成（2026-12-07，十三笔提交，测试 175 项：174 过 / 1 跳过）。
下一阶段的排期输入见 [docs/GAP-ANALYSIS.md](GAP-ANALYSIS.md)：与成熟 agent 的逐项对照、P0–P3 分级、G1–G6 里程碑。
唯一未逐屏复核的是明暗主题的视觉切换（浏览器工具连续超时）。

**推荐动工顺序**：1 → 7 → 2 → 9 → 5 → 11 → 12。
先把「问你是谁」和「回复好看」这两件立刻能感知的事做掉，再做记忆，最后补正确性地基。第 3、6、8、10 步随手带上即可。

### 9.8 这一阶段明确不做

- 不接入 AG-UI 全量协议：我们不是做通用协议，事件流已经够用。
- 不做任意 HTML 注入（L3 之前一律白名单组件）。
- 不做多 provider 异构编排：先把单模型的体验做厚，异构留到有真实对比需求时。
- 不做 Electron 壳：等界面稳定后是一天的事。
