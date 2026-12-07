# 工具层：内置 + MCP

> 2026-12-07。原则：**能复用生态就不自己造**，只有每次对话都要用、且对延迟敏感的工具才内置。

## 1. 内置工具（已完成）

对齐 Claude Code 的最小集（`Read / Write / Edit / Bash / Glob / Grep` + `WebFetch`）。
内置的理由是它们每次对话都用得上，走 MCP 要 `npx` 拉包、起子进程，冷启动太慢。

| 工具 | 作用 | 需要完全访问 |
| --- | --- | --- |
| `list_dir` | 列目录 | 否 |
| `read_file` | 读文本，带行号，支持 offset/limit | 否 |
| `glob` | 按文件名找，支持 `*` `**` `?` | 否 |
| `grep` | 按正则搜内容，返回 `文件:行号: 内容` | 否 |
| `write_file` | 写/覆盖文件 | **是** |
| `edit_file` | 精确替换，`find` 必须唯一命中 | **是** |
| `make_dir` | 建目录（含父目录） | **是** |
| `run_command` | 执行 shell，30s 超时，输出截 20KB | **是** |
| `web_fetch` | 抓 https 网页转纯文本 | 否 |

**路径监狱**：所有路径 `resolve` 后必须仍在工作区内；符号链接跟随真实路径再查一次；
Windows 上大小写与分隔符归一后再比较。写入类工具在未授权时返回可操作提示，不是静默失败。

**权限模型**：复用界面上已有的「完全访问」开关（`workspace.fullAccess`），
由客户端随请求带给服务端。以后上线上服务时，这个开关要换成服务端签发的权限票据。

## 2. MCP：生态工具即插即用

MCP（Model Context Protocol）是工具接入的事实标准。官方参考实现可以直接 `npx` 起：

| 服务器 | 能力 | 启动方式 |
| --- | --- | --- |
| `@modelcontextprotocol/server-filesystem` | 带访问控制的文件操作 | `npx -y ... <允许的目录>` |
| `@modelcontextprotocol/server-fetch` | 网页抓取并转 Markdown | `npx -y ...` |
| `@modelcontextprotocol/server-git` | 读/搜/操作 Git 仓库 | `uvx mcp-server-git` |
| `@modelcontextprotocol/server-memory` | 知识图谱式持久记忆 | `npx -y ...` |
| `@modelcontextprotocol/server-sequential-thinking` | 分步推理 | `npx -y ...` |
| `@modelcontextprotocol/server-time` | 时间与时区 | `npx -y ...` |

社区还有 GitHub / Slack / Postgres / Puppeteer / Brave Search / Obsidian 等，
见 `registry.modelcontextprotocol.io`。

### 接入方式

```
server/mcp.ts
  ├─ 读 .data/mcp.json（{ mcpServers: { name: { command, args, env } } }）
  ├─ stdio 传输：spawn 子进程，JSON-RPC 走 stdin/stdout
  ├─ initialize → tools/list → 把远端工具注册进同一个 ToolRegistry
  └─ tools/call → 结果转成 tool.result 事件
```

关键约定：

- **工具名加前缀**：`mcp__<server>__<tool>`，避免与内置工具撞名。
- **权限继承**：MCP 工具默认按「需要完全访问」处理，用户可在设置里逐个放开。
- **超时与回收**：单次调用 60s 超时；进程退出后下次调用自动重启一次，仍失败则标记该服务器不可用。
- **失败不阻断**：某个 MCP 服务器挂了，只少那几个工具，不影响内置工具与对话本身。

## 3. 顺序

1. ✅ 内置工具 + 工具循环 + 路径监狱
2. ✅ `server/mcp.ts`（stdio + JSON-RPC 2.0，零依赖）+ `.data/mcp.json`
3. ⬜ 默认装 3 个：`fetch`、`memory`、`sequential-thinking`（示例见 `docs/mcp.example.json`）
4. ⬜ 搜索类（`web_search`）：需要选服务商（Tavily / SearXNG / Brave），单独配密钥

### 怎么开 MCP

```bash
cp docs/mcp.example.json .data/mcp.json   # 改路径与要装的服务器
npm run dev:server                        # 重启后生效
```

启动日志会打印 `已接入 N 个 MCP 工具`。工具名形如 `mcp__fetch__fetch`，
在对话里由模型自己调用；某个服务器起不来只会少那几个工具，不影响对话。

**已知取舍**：`npx` 首次拉包要几十秒，所以 MCP 服务器只在启动时连一次；
改配置需要重启服务。内置工具不受影响。

