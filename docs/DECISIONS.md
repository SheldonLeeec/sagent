# 技术决策

状态使用 **现有基线 / 提案 / 已批准 / 被替代**。提案应附可复现实验、被比较的候选、失败场景、维护代价和迁移方案。

| 决策 | 状态 | 保留或拟验证的方案 | 判定方式 |
| --- | --- | --- | --- |
| D-001 客户端与画布 | 现有基线 | React、TypeScript、Vite 与 React Flow。优先抽取兼容的节点面板、审批和会场 UI。 | 现有构建通过；新增交互须在原入口验证。 |
| D-002 执行器 | 现有基线 | OpenCode CLI 适配器继续支撑文件与工具调用，评估 SDK/本地服务复用其会话和事件能力。OpenHands 作为工具、工作区与沙箱的源码对照。 | 本地夹具已写入并续接；高权限、只读和重启行为仍须集成测试。 |
| D-003 后端服务与持久状态 | 提案 | 独立 Node/TypeScript 服务；优先评估 Fastify 与 SQLite 适配，同时评估复用 RondoFlow/Fastify 的边界或 LoopForge/Go 模块。 | 同一恢复夹具比较事务、事件游标、并发、Windows 启动、迁移与回滚。需用户确认核心结构与存储。 |
| D-004 持久调度 | 已批准 · 首次迁移已实现 | 采用 LangGraph.js 与 SQLite 检查点。RondoFlow/LoopForge 继续作为会议、画布和审批组件来源。 | 写入后故障、并行分支局部失败、审批跨重启、取消和副作用对账；同一组用例和成本记录。 |
| D-005 会议主持 | 提案 | 首选实测 Moot 的主持和讨论模块、RondoFlow 的 Facilitator；Agora 作动态决策对照。当前 AutoGen 轮询移植保留为兼容基线。 | 真实三席测试应有独立立场、动态点名、观点引用、异议保留及预算终止。 |
| D-006 共享交接 | 提案 | 版本化 JSON 为主，Markdown 由结构生成，实际产物用文件引用及校验和关联，Git 可记录版本。 | 见 [API.md](API.md)，双写、失败恢复和旧数据导入实测后确认。 |
| D-007 组织与权限 | 提案 | 优先移植 Paperclip 组织和任务相关模块；复用执行器权限，并由平台统一决策、审计和撤销。 | 独立的负向权限测试，包括 MCP、文件路径、模式切换与撤销。 |

如需批准，提交数据模型变化、旧入口兼容办法、回退路径、复制来源及本机启动代价。批准后再修改核心数据结构、运行边界或跨模块协议。


## S1 试验结果与建议 · 2026-12-03

| 候选 | 已获得的证据 | 用法建议 |
| --- | --- | --- |
| LangGraph.js 1.7.6 + SQLite Saver 1.1.1 | [独立试验](../experiments/recovery/README.md) 验证了进程写入后退出、重启、并行汇合、审批中断跨重启、恢复和一次实际写入。 | **优先直接依赖其图执行、汇合、中断和检查点。** 应用继续保留 OpenCode 作工具执行器。 |
| RondoFlow | 上游 ChainExecutor 源码存在进程内审批等待映射。其部署内重启恢复本次没有试跑。 | 优先提取主持动作、会场组件和画布交互，持久调度先按同一夹具补证据。 |
| LoopForge | 已核实上游审批身份与职责校验代码。完整服务重启和副作用对账本次没有试跑。 | 继续评估复用审批与返工的实现和数据契约。 |

Sagent 仍需自己提供薄适配层，负责运行与角色版本、权限、事件游标、产物引用和副作用对账。SQLite 中的图检查点无法自动保证 OpenCode、脚本或外部服务动作只执行一次。迁移时先保留旧浏览器数据，显式导入并验证数量与 ID，再切换到服务端运行。当前试验未包含浏览器断线续订、旧数据导入或通用外部副作用的补偿；待设计确认后实施。


## D-008 Windows 桌面壳 · 提案

历史提交 `a368909` 有 Electron 的 `desktop/main.js`、`preload.js` 和 electron-builder NSIS 配置；旧包启动已退役的 Python 服务。首选从该提交提取可复用窗口和打包配置，适配现有 Node 服务启动、就绪探针、进程生命周期和应用数据目录。沿用独立本机服务，优先将 Chromium 界面和本机工具执行保持隔离。打包验证须覆盖 SQLite 原生模块、OpenCode 二进制、端口/本机 IPC 边界、首次启动配置、无 Node 环境和数据保留。复用 [Electron 进程模型](https://www.electronjs.org/docs/latest/tutorial/process-model)，优先沿用历史 electron-builder 配置；只有验证不足时再比较 [Electron Forge Windows 安装方案](https://www.electronforge.io/config/makers/squirrel.windows)。

2026-12-03 实施记录：D-008 的桌面预览已接到现有 Node 服务，独立窗口和服务访问验收通过。使用 Electron 45.2.1 和现有 Node 24。安装包打包、自带 Node、旧数据导入及干净 Windows 验收仍待完成。

2026-12-04 实施记录：安装包改由 `npm --prefix desktop run release` 产出，归档到 `releases/v<版本>/`；构建暂存放系统临时目录并即时清理。

## D-009 应用内更新 · 已批准

采用 `electron-updater` 6.8.11 的 generic 更新源，而不是每次分发新的安装包。理由：安装包约 217 MB，其中 Node、OpenCode、SQLite 原生模块和 Electron 运行时占绝大部分，真正的代码改动只有几 MB；NSIS 的 blockmap 差分能把重复传输压到变化块。

判定：安装版能读到 `latest.yml` 并识别更高版本；下载完成后能停掉本机服务并交给 NSIS 安装；更新不覆盖 `%APPDATA%\Sagent`。

已知边界：

- 更新源地址写进 `resources/app-update.yml`，运行期可用 `SAGENT_UPDATE_URL` 或设置界面覆盖。没有内置托管，需要自行启动 `release:serve` 或把 `releases/latest/` 上传到任意静态站点。
- 差分依赖更新器缓存里的上一版安装包（`%LOCALAPPDATA%\sagent-desktop-updater\installer.exe`）。首次更新或缓存被清空时会退化为整包下载，之后才走差分。
- 安装器未签名，SmartScreen 仍可能提示；更新链路本身不校验代码签名，只校验 `latest.yml` 中的 sha512。
