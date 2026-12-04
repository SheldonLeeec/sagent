# Sagent

Sagent 是一个本地 Agent 工作台，包含对话、会议室和工作流画布。

## 启动

使用 Node.js 24 或更新版本。在 `app` 目录执行：

```powershell
npm ci
npm run dev
```

打开终端给出的本机地址。构建后也可以用 `npm run preview` 运行，预览服务包含模型和 OpenCode 接口。

默认连接使用 DeepSeek。桌面版可以在「角色与 API 设置」中直接填写并保存 API Key，无需重启。可以在项目根目录的 `.env` 中设置 `DEEPSEEK_API_KEY`，也可以用系统环境变量。添加其他 OpenAI 兼容 API 时，在「角色与 API 设置」中填模型名、API 基地址和密钥环境变量名。无密钥的本机接口可将变量名留空。修改环境变量后重启服务。

## 工作方式

- **对话。** 工作区关联本机目录，可创建多条独立对话。完全权限使用 OpenCode 运行工具，以启动 Sagent 的操作系统账号权限执行。关闭完全权限时使用模型对话。可选择工作区 `.opencode/skills/`、`.agents/skills/` 和 `.sagent/skills/` 内的技能。
- **会议室。** 分别选择主持人和与会者，为角色编辑性格、能力、API 和模型。主持人发布议题，每轮包含按顺序发言、交叉回应和主持人总结。到达轮次上限时保留未决结论。大屏和完整记录均可下载 Markdown。会议只访问模型接口。
- **工作流。** 拖动节点、连接端点、选中节点可编辑角色和执行方式。节点在「任务准备」「逐项执行」「最终交付」三个阶段运行，连线决定同一阶段的顺序与上游文档。示例先开会和拆分任务，再逐个执行、双重审核、开迭代会、验收和交付。任务被退回时最多尝试三次，反馈会跟随任务进入下一次尝试。执行节点可启用 OpenCode，审核、验收和交付节点可启用只读检查。每条交接都可查看和下载。
- **记录。** 工作区设置、对话记录和画布按浏览器来源存储，会议与工作流由本机服务运行，关闭页面后可继续，重新打开同一浏览器来源后可接回记录。运行与检查点存放在项目根目录 `.sagent/runs`。服务重启时，模型连接仍需可用。切换预览端口会使用独立的浏览器存储。OpenCode 的运行数据存放在项目根目录 `.sagent/opencode`。

## 开源复用

- [OpenCode](https://github.com/anomalyco/opencode)（MIT）作为实际执行引擎，复用其会话、模型连接和工作区工具循环。Sagent 通过 `opencode run --format json` 调用并读取执行事件。
- [React Flow](https://github.com/xyflow/xyflow)（MIT）直接提供节点、连线、拖拽、缩放和小地图。
- [AutoGen Group Chat](https://microsoft.github.io/autogen/stable/user-guide/core-user-guide/design-patterns/group-chat.html) 的顺序广播与全员共享上下文用 TypeScript 实现，轮询选择代码移植自 [RoundRobinGroupChatManager](https://github.com/microsoft/autogen/blob/main/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_round_robin_group_chat.py)（[Microsoft MIT 代码许可证](https://github.com/microsoft/autogen/blob/main/LICENSE-CODE)）。主持人的议题改写、小结和会议结束规则由 Sagent 实现。
- [AI Roundtable](https://github.com/vyavahare-kishor/ai-roundtable) 用 AutoGen 演示了主持人和对立角色的公开讨论。Sagent 的角色自定义、发言回应轮、纪要和工作流会议节点基于自身需求实现。

## 验证

```powershell
npm test
npm run lint
npm run build
```




### 会议角色表现

- 主持人和与会者每次调用都带入明确的席位身份、参会名单和议题姓名匹配。历史记录根据席位 ID 区分自己的发言和别人的意见，避免把同一个名字当成会外对象。
- 性格用于语气、关注点、优先级和判断方式；专业能力用于相关判断、证据分析或可操作建议。主持人也按其角色资料表述。
- 当缺失的信息只能由用户补充时，主持人可收敛出明确的澄清问题，纪要标为「待用户补充」。
