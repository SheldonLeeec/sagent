# 开源复用台账

调研日期 2026-12-03。已采用指工作区中实际调用或移植的实现。候选指已查源码、许可证或公开接口，尚待按 [S1](ROADMAP.md) 做本机验证与决策。本次未导入候选代码或安装其应用。

## 已采用

| 来源 | 版本或提交 | 原始模块与落地位置 | 改动与许可 |
| --- | --- | --- | --- |
| [OpenCode](https://github.com/anomalyco/opencode) | npm `opencode-ai@1.19.6`，包及平台依赖见 [锁文件](../app/package-lock.json) | CLI 的 `run`、会话和工具 JSON 事件，接入 [app/server/api.ts](../app/server/api.ts)。 | 直接依赖，保留上游包；Sagent 增加启动、模型配置、权限和事件适配。MIT，版权以 [上游许可证](https://github.com/anomalyco/opencode/blob/dev/LICENSE) 为准。 |
| [React Flow](https://github.com/xyflow/xyflow) | npm `@xyflow/react@13.0.3`，完整性见 [锁文件](../app/package-lock.json) | 上游 `packages/react` 的画布、节点、连线、缩放和小地图；接入 [app/src/Canvas.tsx](../app/src/Canvas.tsx)。 | 直接依赖并保留画布署名。Sagent 定义节点数据和编辑器。MIT，保留上游包和 [许可证](https://github.com/xyflow/xyflow/blob/main/LICENSE)。 |
| [Microsoft AutoGen](https://github.com/microsoft/autogen) | 初次移植时未记录 SHA，原始符号和路径已确认 | [RoundRobinGroupChatManager.select_speaker](https://github.com/microsoft/autogen/blob/main/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_round_robin_group_chat.py#L65) → [app/src/meeting.ts](../app/src/meeting.ts)。 | 轮询索引逻辑转为 TypeScript，并为每轮改变首位。Microsoft Corporation，代码适用 [MIT](https://github.com/microsoft/autogen/blob/main/LICENSE-CODE)，文档许可单列。后续发布前补齐已移植片段的来源版本与通知。上游已归档，保留小段来源引用。 |
| [AI Roundtable](https://github.com/vyavahare-kishor/ai-roundtable) | 参考项目 | 圆桌主持、共享消息及直播的方案参考。 | 初版记录为设计参考，未登记源码迁入。 |

包版本及锁文件能复现依赖安装。对于上游 npm 元数据未列出的源码 SHA，保留待核实状态，避免用今天的默认分支猜测当初的版本。

## 优先验证的候选

| 候选和核实版本 | 可直接尝试复用的模块 | 已检查的信息与试跑重点 |
| --- | --- | --- |
| [RondoFlow](https://github.com/rondoflow/rondoflow/tree/2ad96f34c275f892e416ca71d0262af7034fc76a) · MIT · 源码快照更新 11-30 | [TurnRouter](https://github.com/rondoflow/rondoflow/blob/2ad96f34c275f892e416ca71d0262af7034fc76a/packages/server/src/discussion/turn-router.ts)、[ChainExecutor](https://github.com/rondoflow/rondoflow/blob/2ad96f34c275f892e416ca71d0262af7034fc76a/packages/server/src/engine/chain-executor.ts)、`packages/shared/src/discussion.ts` 与 `packages/ui/src/components/panels/discussion-{panel,timeline,controls}.tsx`。 | 已查 TypeScript 主持动作解析、执行图类型和审批入口。**会议和画布的首选源码提取对象**。先接入现有模型适配器验证主持人动态点名，再确定执行器对审批与 Socket 会话的依赖能否隔离，并测试重启后恢复。复制时还需保留 Orchestra 等来源的适用声明。 |
| [Tencent LoopForge](https://github.com/Tencent/LoopForge/tree/b200e66c613f761e77450118276487b21d1cb401) · 上游主体 MIT，第三方另列 · 更新 12-02 | [审批引擎](https://github.com/Tencent/LoopForge/blob/b200e66c613f761e77450118276487b21d1cb401/internal/engine/approval.go)、`internal/domain/approval.go`、`internal/engine/workflow_runner_binding.go`、`web/` 审批与运行界面。 | 已查 Go 审批人的项目职责判断及其 [LICENSE](https://github.com/Tencent/LoopForge/blob/b200e66c613f761e77450118276487b21d1cb401/LICENSE)。优先试复用 UI、审批契约、验收证据和返工机制；比较包级提取与调用独立服务的代价。第三方目录逐项审查。 |
| [Moot](https://github.com/sinaKGT/Moot/tree/51af49ecbaae8842e5cb21ce7f93418bfac64c4c) · MIT · 更新 10-18 | [ModeratorBrain](https://github.com/sinaKGT/Moot/blob/51af49ecbaae8842e5cb21ce7f93418bfac64c4c/src/moot/engine/moderator.py)、`src/moot/core/moderator.py`、`frontend/` 会场。 | 已检查主持人开场、选择下一席、轮次总结及报告入口。优先对比 RondoFlow 的点名和讨论 UI；试跑初稿可见性、轮次状态、模型混用和回放。Python 模块可调用或按精确来源移植。 |
| [Agora](https://github.com/jgabor/agora/tree/a9d14f87aad10fc0e60aafefa0472e3e865453f8) · GitHub 识别 MIT · 更新 11-23 | 议题分歧路由、定向响应和停止条件；源码树中的 `internal/output/deliberation.go` 为输出入口。 | 已确认本条指 `jgabor/agora`，上游说明可围绕核心分歧选择下一动作。读取具体策略实现、文件级许可证和安装运行仍待完成。 |
| [Paperclip](https://github.com/paperclipai/paperclip/tree/6e340a3f962c60e2723c780389db878ce7ff74c7) · MIT · 更新 12-03 | [Case Handoff Schema](https://github.com/paperclipai/paperclip/blob/6e340a3f962c60e2723c780389db878ce7ff74c7/packages/shared/src/case-handoffs.ts)、任务与员工模型、审批队列和组织 UI。 | 已查 Zod 交接验证器和交接生命周期。优先验证直接复用结构与类型，检查能否隔离其运行时依赖并兼容 Sagent 的文件引用、并发版本与员工能力。 |

## 其他候选

- **[LangGraph.js](https://github.com/langchain-ai/langgraphjs)。** 查过检查点、成功分支保留和中断恢复。优先评估直接依赖图调度和持久检查点，试验副作用已发生但检查点未提交的场景。 [源码与许可证](https://github.com/langchain-ai/langgraphjs/blob/main/LICENSE) · [持久化文档](https://github.com/langchain-ai/langgraphjs/blob/main/docs/docs/concepts/persistence.md)
- **[Temporal TypeScript SDK](https://github.com/temporalio/sdk-typescript)。** 对照长期运行、重试和可恢复的等待；评估附加进程、Windows 开发和恢复语义。源码级检查与试跑尚待完成。 [许可证](https://github.com/temporalio/sdk-typescript/blob/main/LICENSE)
- **[OpenHands](https://github.com/OpenHands/OpenHands)。** 调研执行 SDK、工作区会话和文件 UI，作为 OpenCode 的互补来源；开源部分与其他模块的许可证须逐目录核实。 [上游仓库](https://github.com/OpenHands/OpenHands)
- **[CrewAI](https://github.com/crewAIInc/crewAI)。** Python 编排和员工角色的备选，先核对 Flow 状态、层级任务和额外运行时需求。 [上游仓库](https://github.com/crewAIInc/crewAI)
- **[Microsoft Agent Framework](https://github.com/microsoft/agent-framework)。** AutoGen 的上游推荐后继，保留独立评估项。优先验证本地 TypeScript 候选，只有可复用范围或可靠性得到实证时再比较其 Python/.NET 运行时的代价。 [AutoGen 维护声明](https://github.com/microsoft/autogen)

## 新增一条复用记录

记录项目名、仓库、精确 SHA 或 npm 版本、原路径、落地路径、采用方式、改动、适用许可证与版权、完整性信息、验证环境与命令、上游更新方式和回退办法。复制出来的代码保留上游声明。截取具体文件前核对该文件及其直接依赖的授权边界。

## 桌面预览复用

| 来源 | 已复用方式 | 修改范围 |
| --- | --- | --- |
| Sagent 自有历史提交 `a368909` | 沿用 `desktop/main.js` 的独立窗口和启动本机服务结构。 | 现入口为 [main.cjs](../desktop/main.cjs) 和 [backend.mjs](../desktop/backend.mjs)。后端改接当前 Node/Vite，移除旧 Python 启动与旧 preload 依赖。 |
| [Electron](https://github.com/electron/electron) | 直接依赖 Electron 45.2.1，使用 BrowserWindow、进程沙箱与会话过滤。 [锁文件](../desktop/package-lock.json) | 上游 MIT。Windows x64 运行时由 npm 包内官方 SHA-256 核对，未修改上游二进制。 |

## Markdown 渲染复用

直接依赖 [react-markdown 10.1.0](https://github.com/remarkjs/react-markdown) 与 [remark-gfm 4.0.1](https://github.com/remarkjs/remark-gfm)，均为 MIT，版本与完整性记录在 [app/package-lock.json](../app/package-lock.json)。[MarkdownReply](../app/src/MarkdownReply.ts) 共用于三种模式，增加对模型在表格每行开头多出的反斜杠的兼容处理。

## Windows 打包

沿用历史提交的 electron-builder NSIS 方式，使用 [electron-builder 26.18.0](https://github.com/electron-userland/electron-builder) 和已缓存的 Electron Windows 发行包。新增 [打包脚本](../desktop/scripts/build-installer.mjs) 以显式收集应用运行时，排除开发依赖、重复的 OpenCode 二进制和 SQLite 中间文件。Node.js 二进制与其对应版本的许可证随包附带。

## 应用内更新

直接依赖 [electron-updater 6.8.11](https://github.com/electron-userland/electron-builder/tree/master/packages/electron-updater)（MIT，与 electron-builder 同仓），使用 generic 更新源和 NSIS blockmap 差分。只用其检查、下载、安装三段流程，界面、更新源解析和发布归档由 [updater.cjs](../desktop/updater.cjs)、[Updater.tsx](../app/src/Updater.tsx) 与 [release.mjs](../desktop/scripts/release.mjs) 自行实现。没有复制上游源码，也没有引入额外的更新服务端。

## 界面图标与类名

直接依赖 [lucide-react 1.87.0](https://github.com/lucide-icons/lucide)（ISC）提供全部界面图标，替代此前手写的内联 SVG 与字符符号；类名拼接使用 [clsx 2.1.1](https://github.com/lukeed/clsx)（MIT）。两者版本记录在 [app/package-lock.json](../app/package-lock.json)。布局、配色和组件形态参考同类桌面 Agent 产品的信息层级，未复制其源码或素材。

## 启动动画

启动页用 CSS 关键帧与内联 SVG 自行实现，**没有引入动画库**（未引入 GSAP、Lottie 或 Rive）。参考了 [Electron 自定义窗口](https://electronjs.org/zh/docs/latest/tutorial/custom-window-styles) 与 [ImageView](https://electronjs.org/zh/docs/latest/api/image-view) 的启动页模式：Electron 侧可以选择无边框窗口或原生 ImageView 占位，本实现选择应用内启动页，使浏览器预览与安装版共用同一份动画，也避免维护第二份 HTML。

## T3 Code 复用评估（2026-12-04）

[T3 Code](https://github.com/pingdotgg/t3code) 是 MIT 许可、约 8.8 万星的编码 Agent 控制台：本机 Node 服务驱动已登录的 Claude Code / Codex / Cursor / OpenCode 等 CLI，Electron 桌面端、Web 端和移动端共用一套线程。**结论：不能整体搬进本项目**，原因是产品模型与工具链都不同代，不是代码质量问题。

| 维度 | T3 Code | 本项目 |
| --- | --- | --- |
| 产品形态 | 单线程控制台，一个线程跑一个 CLI | 对话 / 会议室 / 工作流三模式，多角色席位与交接记录 |
| 运行环境 | Node 26.13.1 + pnpm 12 + `vite-plus` | Node 24 + npm + Vite |
| 前端基座 | Tailwind 4 + Base UI + TanStack Router + Effect + Clerk | 手写 CSS + 无路由 + 少量 Context |
| 仓库规模 | 6 个 app（desktop/web/server/mobile/docs/marketing）+ 29 个 package | 1 个 app + 1 个 Electron 壳 |

可以直接借鉴或摘取的部分：

- `packages/provider-opencode`：他们驱动 OpenCode 的会话、事件与权限处理比本项目的 300 行实现完整，但它基于 Effect，引入等于同时引入 Effect 运行时。
- 线程渲染与 diff 展示（`@pierre/diffs`、TipTap 输入框）：组件与自家 `@t3tools/contracts` 绑死，摘取需要连同数据契约一起搬。
- 想整体复用的话，正确做法是按 MIT 条款 fork 并换成自己的品牌（他们的商标政策要求改名换标），但那样得到的是另一款产品，本项目的会议与工作流不会保留。

真正可落地的是**只换渲染层**：引入 Tailwind 4 + Base UI，把消息线程和输入框换成成熟组件，保留现有 `app/server` 与三模式数据模型。
