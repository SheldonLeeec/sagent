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
| `search_images` | 只检索不下载（360 图片接口），返回标题/尺寸/来源/原图与缩略图地址 | 否 |
| `fetch_images` | **看图默认用它**：一次完成检索 + 挑图 + 下载，自动跳过占位图/403/证书过期，返回可直接显示的 markdown 行 | 否 |
| `fetch_image` | 下载指定一张到 `.data/uploads/`，返回可显示的 `/api/file/<id>` 与拍摄参数 | 否 |

### 图片通道（2026-12-07，2026-12-08 加固）

三个约束，缺一条就变成「把风险交给模型」：

1. **只收四种位图**：jpeg / png / webp / gif，**不收 SVG**（能带脚本）；
2. **按魔数嗅探**，不信 `Content-Type`：HTML 伪装成图片会被拒；
3. **外链不由浏览器直连**：统一由服务端代理下载，前端只认 `/api/file/<20位内容哈希>`，
   避免把用户 IP 与阅读行为泄露给第三方图床。

单张上限 8MB，只留最近 500 张；EXIF 只取机型/镜头/光圈/快门/ISO，**GPS 不读**。

### 版权口径（2026-12-08）

这一条不是技术问题，是能不能公开部署的问题：

- 图都是**从公开图库检索来的第三方内容**，不是我们拍的、也不是授权素材。
- 所以：图注必须保留来源域名（`fetch_images` 写进 alt）；正文里不许出现
  「我拍的」「官方图」「授权图」这类会让人误认为是自有内容的说法。
- 用户要商用、出版、对外发布时提醒一句「公开检索所得，商用前需自行确认授权」——
  只在相关时说，不每张图都念一遍免责声明。
- 图注里的尺寸（`1024×684`）不只是给人看的：前端会把它写进 `<img width height>`，
  让浏览器在图片下载完成前就按比例留白，否则每张图加载完都会把下面正文推一下
  （图组四张就跳四次）。

**还没做的**：缩略图。现在图组里的图直接拿原图（平均 ~200KB，最大 2.5MB），
本地无所谓，上线按流量算钱。要做的话在落盘时用 sharp 生成 480px 版本，
列表用缩略图、点开用原图 —— 依赖一个需要编译的包，所以留到确定要上线时再引。

**占位图拦截**（2026-12-08）：图床对盗链常回「假成功」——实测 360 图片对部分站返回
130 字节、24×24 的 PNG。它能过魔数嗅探，界面上却是一个小方块。落盘前按「≥2KB 且宽高 ≥100px」
判定，不合格直接当失败，让调用方换下一条。

**假地址清洗**（2026-12-08）：模型见过成功案例后，会在**没调工具**的轮次里照着编
`![...](/api/file/<id>)`。提示词管不住，所以在服务端收尾时逐个核对磁盘：不存在的 id 换成
「（图片未取到：说明）」，并通过 `text.replace` 事件整段替换已流式输出的正文。
前端 `Image` 还有一层 `onError` 兜底，显示「图片未能加载」而不是破图图标。

**检索质量**：两级排序 —— 先看标题里有没有查询核心词（「蒙娜丽莎的画作」剥成「蒙娜丽莎」），
再按「成片/资讯配图」加减分（海报、图赏、横评降权；原图、高清、样张加权），同分保持原序。
宽高 <200px 的条目排在后面。实测「历史事件」这类泛词命中率差，提示词要求先问清具体事件/年代再搜。

**三源与「假限流」**（2026-12-08）：连续搜索时 360 回 HTML、百度回
`{"antiFlag":1,"message":"Forbid spider access"}`，看着像限流，其实是**请求头太干净**被反爬。
补 `accept-language` + `accept-encoding: identity` + `referer` 后全部恢复，且快 3–10 倍。
现在顺序是 360 → 百度 → Bing；每源都要过一道「标题命中核心词」的相关性门槛，
不达标就当没搜到 —— 实测 Bing 对中文生僻型号会回环球影城、赛博朋克，把它交给模型比没图更糟。
查询过具体（「唯卓仕 50mm F2 Air 样片」）时 360 可能 0 条，会自动退到简化词「唯卓仕 50mm」。

### 视觉组件（2026-12-08）

「照片适时出现」分两层：判断力（什么内容配什么图）和呈现力（配成什么样）。

| 组件 | 用在什么时候 |
| `:::gallery` | 并排才有对比意义：不同焦段 / 不同版本 / 不同年代。2–4 张，每张标出差异点 |
| `:::product` | 讲某一件具体的东西（器材、商品、机型）：图 + 名称 + 参数 chips + 价格 + 一句话判断 |
| `:::compare` | 规格取舍、方案对比 —— 表格已经把差别说清，不配图 |
| `:::html` | 「动手调一下才明白」的（焦段模拟器、参数滑块），跑在隔离沙箱里 |

判断规则写在系统提示词第 7 条：动笔前先看这段有没有「让人想看见」的东西（型号、地点、作品、
人物、年代、参数差异），有就配，纯代码/纯推理一张都不要；一段回答最多 4 张，图要紧贴它解释的那段。

围栏解析的两个坑（都修了）：
1. `:::` 夹在正文中间时会被前面的段落吞掉 —— 段落收集的 break 条件漏了 `:::`，导致组件长期只
   在段首生效；
2. 模型会写 `:::gal` / `:::prod` / `:::tip` 这类简写，认不出就整段漏成代码块。加了别名表；
   实在认不出且没闭合的，整段吞掉，不在正文里露一行指令。

**路径监狱**：所有路径 `resolve` 后必须仍在工作区内；符号链接跟随真实路径再查一次；
Windows 上大小写与分隔符归一后再比较。写入类工具在未授权时返回可操作提示，不是静默失败。

**权限模型**：复用界面上已有的「完全访问」开关（`workspace.fullAccess`），
由客户端随请求带给服务端。以后上线上服务时，这个开关要换成服务端签发的权限票据。

### 命令预检（2026-12-08）

`run_command` 在执行前会过一遍 `assessCommand`（`server/sandbox.ts`），分三档：

| 档位 | 处理 | 例子 |
| --- | --- | --- |
| danger | **直接拒绝**，给替代做法 | `rm -rf /`、`format c:`、`dd of=/dev/sda`、`curl … \| sh`、`powershell -enc`、`sudo`、写 `/etc/` |
| caution | 放行，但结果里标一句「有副作用」，并记审计 | `npm install`、`curl`、`git push --force`、`git reset --hard`、`rm` |
| safe | 正常执行 | `npm test`、`git status`、`ls`、`grep` |

规则故意写得窄：只匹配「明确要命」的形态。`rm -rf ./dist` 是 caution 不是 danger ——
把正常清理也拦掉，工具就没人用了。

**子进程环境**用白名单（`sandboxEnv`），不继承 `process.env`。原因很实在：那里面有模型密钥，
一条 `printenv` 就抄走了，配合出网就送出去了。

超时与取消会调 `killTree` 杀**进程树**：只杀 shell 的话，它起的子进程会变孤儿继续跑。

每条命令（含被拦下的）写一行到 `.data/audit/commands.jsonl`，只记规则名和前 200 字命令，
不记输出 —— 审计本身不该成为新的泄露面。

**这一层挡不住什么**，要说清楚：

- **编码绕过**：`echo cm0gLXJmIC8= | base64 -d | sh` 这类拼装不匹配规则，会放行；
- **脚本内部行为**：`npm run build` 里如果有个脚本在删东西，预检看不到；
- **网络出口**：能 `curl` 就能传数据出去，这层只管「明显危险」，不管「数据外流」。

所以它是「防手滑和防模型犯浑」，**不是系统级隔离**。真正的边界要靠容器或 WSL 命名空间
（P0-4.1 的后半段），规则只负责决定「什么时候该问人」。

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
# 1. 用镜像预装（直连 npm 官方源会卡死，npx 第一次拉包能挂到超时）
npm install -D open-websearch --registry=https://registry.npmmirror.com

# 2. 写配置（.data/mcp.json 已在 .gitignore 里）
#    见 docs/mcp.example.json

# 3. 重启服务
npm run dev:server
```

启动日志会打印 `已接入 N 个 MCP 工具`，工具名形如 `mcp__web-search__search`。

**设置 → 连接器**：列出配置里的服务器、点「检测」逐个启动并报出「几个工具 / 耗时 / 为什么起不来」。
改完 `mcp.json` 点「重新加载」即可，不用重启服务。

**踩过的坑**

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `initialize 超时` | `npx` 首次拉包卡在官方源 | 用镜像预装，配置里直接写 `node <绝对路径>/build/index.js` |
| 服务启动被卡住几十秒 | MCP 在 listen 之前加载 | 改成 listen 之后异步加载（`index.ts`） |
| 搜索返回 0 条 | DuckDuckGo 在当前网络不可达 | 默认引擎换 `baidu`，或 `bing` |
| 工具名带连字符 | 服务器名 `web-search` 原样保留 | 模型调用时按全名，别自己缩 |
| **参数路径带空格就起不来** | 原来对 Windows 一律 `shell: true`，args 被重新拼成命令行，`"C:/Program Files/x.js"` 被拆成两段 | 只在 `.cmd`/`.bat`/裸命令时经 `cmd /d /s /c` 包一层，命令行外套引号 + `windowsVerbatimArguments`（cross-spawn 那套）；绝对路径的 `node` 直接 spawn |
| **命令拼错把服务带崩** | spawn 失败走 `error` 事件，不是抛异常；没有监听器就是 uncaught | 补 `error` 监听，标记连接已死并拒绝后续请求 |
| 退出后子进程残留 | 走 `cmd.exe` 时只 kill 了 cmd，真正的 node 变孤儿 | `close()` 走 `killTree` |

### 搜索的两种开源路线

| 方案 | 授权 | 要 key | 代价 |
| --- | --- | --- | --- |
| **open-webSearch** | 开源 | 不要 | 抓公开搜索页，稳定性看网络；已接好 |
| **SearXNG** | AGPL-3.0 | 不要 | 自建 Docker；`settings.yml` 里默认只开 `html`，要加 `json`，否则 403 |

SearXNG 更稳但要维护一个实例；open-webSearch 零成本，够用就先跑着。
真要长期稳定，建议后者做兜底、前者做主力。


