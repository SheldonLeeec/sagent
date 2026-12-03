# Sagent 会议室实现交接

2026-12-02 · Windows 桌面原型

## 实现评价

改动前，Council 已有角色配置、主持人策略接口、事件流和持久化记录。这些结构足以支持迭代。会议体验薄弱的地方在于角色各说一轮后，主持人主要按证据条数和自报置信度选提案，原有写入模式还会把生成轮次笔记的文件变化当作通过依据。界面最多可选五席，默认主持人此前只安排四席发言。

本版桌面会议交付的是**资料讨论和决策建议**。所有已选席位独立提案，主持人选出候选，指定席位带着有效提案一起复核。复核通过才采纳。复核退回时，原因和补充要求进入下一轮的提示。纪要保留各席位的依据、风险、后续建议和采纳结论。

## 开源参考

- AutoGen SelectorGroupChat 提供按上下文选择发言者、限制候选和组合终止条件的模式。Sagent 用确定性的主持人安排全部席位进行初评，再选择一个独立席位做复核。轮次、用量、用时和连续无进展共同决定何时结束。[AutoGen 发言者选择](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html) · [AutoGen 终止条件](https://microsoft.github.io/autogen/dev/user-guide/agentchat-user-guide/tutorial/termination.html)
- CrewAI 的层级流程让管理者分派任务并检查成果。Sagent 保留现有主持人作为流程控制者，把论据复核交给单独的角色。候选来自复核席自己时，改派另一位参与者进行无工具复核。[CrewAI Hierarchical Process](https://docs.crewai.com/en/learn/hierarchical-process)
- Coze Studio 把提示词和能力做成可配置组件。Sagent 沿用了已有角色卡和工具配置，桌面选择角色后由服务端把角色扩展成会议席位。三条参考都在现有 Python 引擎内实现，依赖清单无需额外 SDK。[Coze Studio](https://github.com/coze-dev/coze-studio/blob/main/README.md)

## 运行与定位

1. 在开发环境执行 `python -m sagent.cli serve`，或打开已有的 Sagent 桌面客户端。进入「会议室」，选 2–5 个角色。
2. Mock 可以验证流程。可输入「同名目标文件已存在，批量转换应该跳过、重命名还是覆盖？给出处理建议和验收条件」。Mock 提案和复核均有模拟标识。要比较观点质量，使用已配置的实际模型和可核对的资料。
3. 界面每轮显示提案、依据、风险和补充要求，结束后展开「查看完整会议纪要」。磁盘上可在配置的 rooms 目录中找到该房间的 `room.json`、`events.jsonl`、`checkpoint.json` 和 `report.md`。

| 实现位置 | 职责 |
|---|---|
| `sagent/council/templates.py` | 从已存角色构造席位，优先选择只读审查角色作为复核席 |
| `sagent/council/host.py` | 讨论模式保留完整目标为一个议题，安排所有席位，按现有规则选待复核候选 |
| `sagent/council/engine.py` | 提案阶段只保留角色已获准的文件读取与目录查看工具，复核单独进行，记录事件与纪要 |
| `sagent/web/routes.py` 和 `services.py` | `POST /api/council/start` 接收 `deliberation`，`review.completed` 和 `council.result.minutes` 通过任务事件流发送 |
| `sagent/web/static/app.js` | 桌面显式提交 `deliberation: true`，并渲染逐轮复核与纪要 |

未传 `deliberation` 的 API 调用和现有 CLI 演示继续走原流程。预算检查发生在轮次、席位及阶段之间，已经发出的模型请求可能超过预算阈值。复核是模型对现有证据的判断，会议通过表示通过讨论验收。实际工具执行和工程验收需要各自的结果。

## 验证与后续迭代

- **已验证**：现有 pytest 加上两个 Council 回归用例共 35 项通过。覆盖五席发言、复核退回及重审、讨论模式拦截写入、预算耗尽时停止调度。Mock ASGI 测试跑通启动会议至 SSE 返回完整纪要，前端 JavaScript 语法检查通过。
- **实机验证**：使用已配置的真实模型跑三个会议题，分别覆盖开放决策、基于本地文件的审查，以及资料不足应退回的场景。记录成功率、耗时、用量和人工介入。此次验证运行到 ASGI 与前端语法层，Electron 窗口和真实模型尚待联调。
- **后续版本**：先做会议历史与中断恢复，将当前进程内的复核反馈随轮次记录持久化。再用上面的真题比较规则主持人与按议题动态选席。需要把结论落成实际修改时，引入用户确认后的独立执行任务，并记录测试验收结果。
