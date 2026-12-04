# Windows 桌面版

已经准备好依赖和构建产物的本机，可双击 [Start-Sagent.cmd](Start-Sagent.cmd)。桌面程序在独立窗口显示 Sagent，并自己启动本机服务。

## 目录

| 文件 | 用途 |
| --- | --- |
| `main.cjs` | 主进程：启动本机服务、创建窗口、注册 IPC |
| `preload.cjs` | 暴露给界面的桌面能力：选目录、会话令牌、更新 |
| `updater.cjs` | 应用内更新：检查、差分下载、重启安装 |
| `credentials.cjs` | Windows 加密凭据存取 |
| `backend.mjs` | 启动本机服务的入口，打包后随包附带 |
| `scripts/` | 构建、发布、更新源与冒烟脚本 |
| `licenses/` | 随包 Node.js 许可证 |

## 开发机器首次准备

在仓库根目录使用 Node.js 24 或更新版本：

```powershell
npm --prefix app ci
npm --prefix app run build
npm --prefix desktop ci
npm --prefix desktop run test:smoke
```

首次运行 Electron 需要下载 Windows 运行时。测试在隐藏的 Electron 窗口检查三种模式、界面内的 API 访问、外部无授权访问的拒绝和 Markdown 渲染，并在结束后退出。日常可双击启动脚本，也可以执行 `npm --prefix desktop start`。

若终端里设置了 `ELECTRON_RUN_AS_NODE`，Electron 会退化成普通 Node 进程并报 `Cannot read properties of undefined (reading 'isPackaged')`。启动前清掉该变量即可。

桌面数据默认位于 Windows 的 `%APPDATA%\Sagent`，其中 `runtime` 保存模型调用检查点和 OpenCode 状态。旧浏览器预览的工作区配置、画布和历史需单独导入。在桌面内打开「角色与 API 设置」，选中 API，在「API Key」输入框填入密钥，再点「保存 API」。保存后立即生效。每个 Key 按 API 配置及地址隔离，由 Windows 加密保存在 `%APPDATA%\Sagent\credentials`。桌面已保存的 Key 优先，也可继续使用仓库根目录的 `.env` 或系统环境变量。关闭桌面窗口会退出本机服务；重新打开时使用保存的运行记录来恢复。

上述源码启动方式依赖本机 Node。可分发的安装版见下方，旧浏览器数据仍需独立导入。

## 打包与更新

```powershell
npm --prefix desktop run release                  # 打包并归档到 releases/v<版本>/
npm --prefix desktop run release -- --bump patch  # 先升版本
npm --prefix desktop run release:serve            # 启动更新源（默认 4319）
```

安装版从更新源拉取 `latest.yml`，按 blockmap 只下载变化的块。设置面板的「更新」区可以查看版本、手动检查、看进度并在下载完后重启安装。完整流程、产物结构和排错见 [发布与更新](../docs/RELEASE.md)。

验收更新链路时可以不开界面：

```powershell
& "$env:LOCALAPPDATA\Programs\Sagent\Sagent.exe" --update-check             # 只检查，打印一行 JSON
& "$env:LOCALAPPDATA\Programs\Sagent\Sagent.exe" --update-check --download  # 检查并下载
```

只打本地包、不归档时仍可直接执行 `npm --prefix desktop run dist:win`，产物落在 `releases/build/`。构建机需要 Windows x64 与 Node.js 24；脚本结束会删除暂存目录。

## 安装包验收

在干净的 Windows 测试账户中运行 `scripts/test-installer.ps1 -Installer <安装程序路径>`，可复现安装、移除 PATH 中的 Node 后运行、同版本重装和卸载检查。该脚本会短暂创建系统安装记录，并拒绝覆盖已有 Sagent 安装。

## 0.2.0-beta.1 校验信息

- 文件名 `Sagent-Setup-0.2.0-beta.1-x64.exe`，大小 226,809,595 字节。
- SHA-256 `8154585ED0DF1B41FE1BBD02D4130531966B3E8406A42BE2571199972D8DD625`。
- 安装器未签名。随包 Node.js 24.14.0 来自构建机上的 OpenJS Foundation 签名二进制。
