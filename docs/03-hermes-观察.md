# Hermes Agent 观察笔记

> 来源：https://github.com/NousResearch/hermes-agent
> 记录时间：2026-12-02
> 用途：给 Sagent 的设计取舍提供参照，不是要复刻它。

## 它是什么

Nous Research 做的开源个人 agent，MIT。Python，26 万 star。
定位一句话：**"The agent that grows with you"** —— 强调越用越强，而不是功能多。

和 Sagent 的根本差异：

| | Hermes | Sagent |
|---|---|---|
| 核心 | 单个 agent + 自学习闭环 | 多个 agent + 会议室协作 |
| 交互 | TUI + 消息网关（Telegram/Discord/Slack/WhatsApp/Signal/Email） | 桌面客户端（Electron） |
| 部署 | 本地 / VPS / Docker / SSH / Modal / Daytona / Vercel | 本地电脑为主 |
| 记忆 | 跨会话用户建模 + 自建 skills | 会话级，暂无长期记忆 |

**结论：不是竞品，是互补。** 它解决"一个 agent 怎么越来越懂你"，我们解决"多个 agent 怎么把一件事做完"。

## 六个值得看的机制

### 1. 自学习闭环（最值得学）

- 复杂任务结束后，**自动把过程提炼成 skill 文件**
- skill 在使用中自我改进
- 主动 nudge 自己"这条经验该记下来"
- 用 FTS5 做历史会话全文检索 + LLM 摘要，实现跨会话回忆
- 用 Honcho 做用户建模

这解决了一个真实痛点：**同样的活第二次还得重新教一遍**。我们的会议室每次从零开始，是浪费。

### 2. Skills 系统

程序化记忆，兼容 [agentskills.io](https://agentskills.io) 开放标准。本质是「提示词 + 工具组合 + 触发条件」的打包，可以被显式调用（`/skill-name`）或自动匹配。

### 3. 子 agent 并行

spawn 独立 subagent 做并行支线，每个可以单独指定 provider / model / 限额。
这和我们会议室的 seat 是同一个思路，但它更轻：不需要主持人、不需要状态机，只是"派活 + 收结果"。

**启示：会议室是重武器，日常任务用轻量的 subagent 就够了。两者应该共存。**

### 4. 多执行后端

local / Docker / SSH / Modal / Daytona / Vercel Sandbox 六种。Docker 和 SSH 尤其重要 —— 对"最高权限 agent"来说，隔离是唯一的安全兜底。

### 5. 配置全在界面/命令里

`hermes model`、`hermes tools`、`hermes config set`、Desktop 的 Settings → Model → Subagents。
**从不要求用户编辑 .env。** 这一点我们之前做错了，已经改成设置面板。

### 6. 定时任务 + 交付到任意平台

内置 cron，任务结果可以投递到 Telegram 等。自然语言描述即可。

## 立刻可以借鉴的四件事（按性价比排序）

**P0 · 设置面板** — 已完成。key 在界面里填，存 `.sagent/config.json`，接口只回传掩码。

**P1 · Skills** — 会议室结束后，把成功的执行路径写成 `skills/<name>.md`，
下次同类任务先检索并注入上下文。这是"越用越强"的最小实现。

**P2 · 轻量 subagent** — 日常单任务不必开会。做一个 `spawn_subagent(task, model, tools)`
工具，让主 agent 自己决定要不要并行拆分。

**P3 · Docker 执行后端** — 给"不设防"加一道物理隔离。危险任务进容器跑，
宿主只暴露工作目录。这条和 L4 禁区一起构成真正的安全边界。

## 不该照搬的

- **消息网关**：Telegram/Slack 那套我们暂时不需要，手机端用原生 App 更合适。
- **多执行后端全上**：Modal / Daytona / Vercel 是给云端部署场景的，个人电脑用不上。
- **TUI**：我们已经有桌面客户端，TUI 是给服务器场景的。

## 一句话总结

Hermes 证明了一件事：**agent 的长期价值不在单次任务完成度，而在积累**。
我们的会议室解决了"一次做完"，但还没解决"下次更快"。Skills 是补上这一环的最短路径。
