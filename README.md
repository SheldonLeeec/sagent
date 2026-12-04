# Sagent

Sagent 是一套本地优先的 AI 组织与协作平台。用户为 AI 员工配置角色、模型、技能和权限，用同一批员工进行独立工作、主持会议和自动化交付。

**当前状态：本地首版。** 三种模式已有可运行入口，服务端已接管会议和工作流执行，已用真实模型验证两轮会议和一条含审核返工的文本工作流。Windows 安装版支持应用内更新。源码位于 [app](app)，当前实际功能和验证证据见 [PROGRESS.md](docs/PROGRESS.md)。

## 目录

```
sagent/
├── app/            React 界面与本机服务
├── desktop/        Electron 壳、打包与更新，脚本在 desktop/scripts/
├── docs/           项目文档与界面验收截图
├── releases/       发布产物：v<版本>/ 归档与 latest/ 更新源（不进版本库）
├── experiments/    独立技术试验
└── AGENTS.md       接手项目的 AI 先读这里
```

## Windows 桌面版

安装包与更新元数据生成在 `releases/`，包含桌面和本机运行时。若在源码目录运行，双击 [Start-Sagent.cmd](desktop/Start-Sagent.cmd) 可打开独立预览窗口。见 [桌面说明](desktop/README.md)。

安装版启动后会自动检查更新，只下载变化的数据块，不需要每次重新拿整个安装包。发布一条新版本：

```powershell
npm --prefix desktop run release -- --bump patch
npm --prefix desktop run release:serve
```

细节见 [发布与更新](docs/RELEASE.md)。

## 本地启动

```powershell
cd app
npm ci
npm run dev
```

使用 Node.js 24 或更新版本，打开终端显示的本机地址。默认 DeepSeek 接口读取项目根目录的 `.env` 或进程环境中的 `DEEPSEEK_API_KEY`。其他兼容接口的配置见 [运行手册](app/README.md)。

## 项目文档

| 我想看 | 文档 |
| --- | --- |
| 给后续 AI 的项目主提示词原文 | [MASTER_PROMPT.md](docs/MASTER_PROMPT.md) |
| 项目做什么、三种模式如何配合 | [PRODUCT.md](docs/PRODUCT.md) |
| 现在的架构、下一版边界和技术选型 | [ARCHITECTURE.md](docs/ARCHITECTURE.md)、[DECISIONS.md](docs/DECISIONS.md) |
| 每一步先做什么、怎么做、如何验收 | [ROADMAP.md](docs/ROADMAP.md) |
| 全部工作项和验收条件 | [CHECKLIST.md](docs/CHECKLIST.md) |
| 现在做到了哪里、证据和阻塞 | [PROGRESS.md](docs/PROGRESS.md) |
| 该直接使用或复制哪些开源模块 | [UPSTREAM.md](docs/UPSTREAM.md) |
| 怎么打包、怎么发版、客户端怎么更新 | [RELEASE.md](docs/RELEASE.md) |
| 开发流程、代码和 Git 守则 | [AGENTS.md](AGENTS.md)、[CONVENTIONS.md](docs/CONVENTIONS.md) |
| API、事件和文档交接合同 | [API.md](docs/API.md) |
| 测试、故障演练和验收 | [TESTING.md](docs/TESTING.md) |
| 版本变化 | [CHANGELOG.md](docs/CHANGELOG.md) |
