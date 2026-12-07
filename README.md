# Sagent · UI 壳子

界面先行：先把所有屏幕和交互定下来，再往里面填实现。当前**全部是假数据**，没有后端、没有模型调用、没有落盘。

## 跑起来

```bash
npm install --registry=https://registry.npmmirror.com   # 本机直连 npm 源很慢，用镜像
npm run dev:server     # 本地服务 http://127.0.0.1:8787（另开一个终端）
npm run dev            # http://localhost:5178
```

前端只写相对路径 `/api/...`，由 Vite 代理到 8787；以后上线上服务只换 `src/api.ts` 的 baseURL。

想看演示回放而不连服务：`VITE_ADAPTER=mock npm run dev`。

`npm run build` 产出静态文件到 `dist/`；`npm test` 跑工作流引擎断言；`npm run typecheck` 做类型检查（`tsconfig` 严格模式）。

持久化：主题、账户、工作区/会话、角色、分组、API、角色使用次数、工作流都写 localStorage；会议运行态不持久化（定时器无法恢复）。

## 现在有什么

- **左栏**：品牌、**会话搜索（置顶）**、新建会话 / 新建工作区 / 角色与 API、「最近」（三级收起）、「工作区」（三级收起，组内直接列会话：置顶、重命名、移动到工作区、删除）。重命名是行内输入，删除会先弹确认。
- **账户**：本机账户系统（新建、切换、删除、退出登录），只存 localStorage，没有真实鉴权；底部账户卡点开是套餐 / 积分 / 菜单面板。
- **对话**：用户气泡在右、AI 在左带头像，悬停有复制 / 编辑 / 回退，AI 消息有复制 / 重新生成。运行中灰字是工具动作、白字是关键节点；完成后收成「已完成 Xs ›」，默认只给结论，点开才看过程（有细节的步骤右侧带箭头，点了才展开）。多条会话可以各自跑，互不打断。
- **会议室**：主持人 + 与会席位（默认 4 人，与演示脚本一致）、按轮次展开的议程 / 发言 / 提问 / 结论；结论逐字输出，可导出 Markdown 纪要。会议记录在宽屏常驻、窄屏是右侧抽屉。
- **工作流**：积木画布。角色库按分组拖入或点击添加；滚轮缩放（以光标为锚点）、按住空白处拖动画布、百分比按钮复位视图；积木右键复制 / 设为起点 / 切类型 / 删除；启动后按 `src/flowEngine.ts` 算出的波次点亮，日志常驻在画布下方。画布按内容尺寸铺开，长链不会被裁掉；「适配」一键缩放到全部积木，套模板和第一次进入时会自动适配。
- **中断语义**：对话的运行在后台继续（切模式 / 切会话 / 开设置都不打断），回来能看到完整结果；切走工作流会停止播放并留下「已离开画布」；切走会议室会暂停在当前轮，回来点「继续」接着开；刷新页面时把「运行中」恢复成「已停止」，不会卡住输入区。
- **设置**：账户与工作区（跟随当前工作区显示目录与权限）、角色库（树状分组、新建分组 / 角色、编辑、AI 润色、上传头像）、API 与模型、外观（6 套主题）、更新、关于。
- **右侧面板**：会议室记录 / 工作流角色库。宽屏常驻一列；窄于 1180px 变成可收起的抽屉，不再直接隐藏。
- **窄窗口**：设置双栏自动收窄、角色库改为上下堆叠、工作流工具条换行，保证 1000px 左右仍可完整操作。

## 目录

```
src/
  App.tsx          外壳与模式切换
  Rail.tsx         左栏
  ChatView.tsx     对话线程（含极简 Markdown 渲染）
  MeetingView.tsx  会议室
  FlowView.tsx     工作流画布（缩放、平移、连线、播放、撤销）
  flowEngine.ts    执行计划：等齐入边、并行、回环按轮次重复（纯函数）
  runtime/         运行层：契约、run 管理、事件投影、适配器（mock / 后续 http）
  Composer.tsx     输入区
  SettingsView.tsx 设置整页
  Accounts.tsx     本机账户：存储、账户面板、登录 / 切换弹窗
  storage.ts       本机 JSON 存储（坏数据回退默认值）
  ErrorBoundary.tsx 渲染兜底，避免白屏
  WorkspaceDialog.tsx 新建工作区
  RoleLibrary.tsx  文件夹式角色库弹窗（输入区「其他角色…」用）
  data.ts          假数据与类型
  icons.tsx        内联 SVG 图标
  styles.css       全部样式（设计变量在文件顶部）
```

## 约定

- 颜色、圆角、间距都走 `:root` 里的变量，不要在组件里写死色值。
- 组件只接收 props，不直接读全局状态；等接后端时，状态会集中到一层，组件不用改。
- 「看起来能点」的东西必须是 `<button>`，不要把可点区域写成 `div`。

## 编排协议

递归派发 / 逐级回传（调用栈，不是轮次循环）的完整语义、返回包契约、预算与终止、失败矩阵、接口草案，见 [docs/ORCHESTRATION.md](docs/ORCHESTRATION.md)。

## 运行层

界面不直接调模型。一次运行 = 一份 `TaskSpec` 交给 `AgentAdapter`，适配器把过程发成 `RunEvent`，`applyEvent` 再把事件折进 `Entry`。

- `runtime/contracts.ts` — 任务说明书、返回包、预算、事件集，逐条对齐 `docs/ORCHESTRATION.md`
- `runtime/runStore.ts` — 启动 / 取消 / 卸载收尾，按 `taskId` 各管各的，互不打断
- `runtime/project.ts` — 事件 → 界面条目的唯一投影点；`TraceItem` 只是 `RunEvent` 的视图，不是数据源
- `runtime/spec.ts` — 把一条用户消息包装成 `TaskSpec`
- `runtime/adapters/mock.ts` — 演示回放。接真模型时换成 http 适配器，界面一行不用改

## 工作流怎么跑

画布上的「启动」是**单次路径预览**：`planFlow(blocks, edges, rounds, startId)` 把图算成一串 `{ id, round, wave }`，按波次点亮。

- 一块积木**等齐所有入边**才激活 → 汇聚节点就是「全部确认再往下」；
- 一块积木**连出多条** → 同一波次同时激活，即并行；
- 往左连的边标记为 `loop`（「返回上级」），表示把结果交回上一层再判断；画布只演示一遍结构，真正的递归回派由 `docs/ORCHESTRATION.md` 的调度器负责；
- 环体只包含「回环目标到回环起点」之间的积木，环外的上游只跑一次。

公司式流程（`全自动交付（含回派复核）` 模板）就是：接到需求 → 写规格 → 拆小任务 → **执行 → 双路复核 → 汇聚 → 回派确认（回环）** → 小任务全部完成 → 终审 → 交给你。断言在 `tests/flow-engine.test.mjs`。

## 下一步

完整的三阶段计划（对话 → 会议室 → 工作流）、端口清单与线协议草案见 [docs/ROADMAP.md](docs/ROADMAP.md)。

1. ~~定数据契约~~ 已落：`src/runtime/contracts.ts` 把 `TaskSpec` / `TaskResult` / `Budget` / `RunEvent` 写成了代码。
2. **本地服务 `server/`**：一个 SSE 端点，密钥只在服务端，Vite proxy 转发。先跑通单 agent 一轮（流式 token、真 `AbortController`、刷新不卡）。
3. **调度器** `runDispatcher`：递归派发 + 逐级回传 + 预算与返回包校验，用可验收任务验证 `criteria` / `evidence` 闭环。
4. 会议室 / 工作流复用同一个 runtime；最后再加 Electron 壳。
