# 发布与更新

安装版通过 `electron-updater` 的 generic 源更新。客户端只下载变化的数据块，不再整包替换。

## 一条命令发布

```powershell
npm --prefix desktop run release                 # 用当前 desktop/package.json 版本
npm --prefix desktop run release -- --bump patch # 先升版本再打包
```

脚本按顺序做四件事：构建前端 → 打包 NSIS 安装程序 → 归档到 `releases/v<版本>/` → 刷新 `releases/latest/`。构建结束后自动删除暂存目录，不再像以前那样在 `desktop/` 下堆出几百 MB 的 `release-stage-*`。

产物：

| 路径 | 用途 |
| --- | --- |
| `releases/v<版本>/Sagent-Setup-*.exe` | 安装程序，交付给人 |
| `releases/v<版本>/*.exe.blockmap` | 差分块索引，客户端按块更新 |
| `releases/v<版本>/latest.yml` | 版本元数据，更新源根目录必须有这个文件 |
| `releases/v<版本>/release.json` | 本次发布的版本、大小和 SHA-256 |
| `releases/latest/` | 更新源目录，硬链接到最新一版，不额外占盘 |

`releases/` 已加入 `.gitignore`，安装包不进版本库。

## 启动更新源

```powershell
npm --prefix desktop run release:serve              # 默认 4319 端口
npm --prefix desktop run release:serve -- --port 5000
```

服务把 `releases/` 当静态站点提供，支持 Range 请求，启动时会打印本机和局域网地址。把 `http://<地址>:4319/latest` 填进「角色与 API 设置 → 更新 → 更新源」即可。

也可以把 `releases/latest/` 里的三个文件直接上传到任意静态托管或 GitHub Releases，再把地址换成上传后的目录。

## 客户端行为

- 安装版启动约 8 秒后自动检查一次，失败静默；源码运行固定显示「不支持」，不会尝试替换自己。
- 设置面板的「更新」区可以手动检查、查看下载进度、重启并安装，也能改更新源，改完立即生效并保存在 `%APPDATA%\Sagent\update.json`。
- 下载走 blockmap 差分，通常只有几 MB；安装前会先停掉本机服务，避免 `node.exe` 被占用。
- 更新不覆盖 `%APPDATA%\Sagent`，角色、API 配置、加密凭据和工作区记录都保留。

## 实测结果 · 2026-12-04

| 场景 | 传输量 | 结果 |
| --- | --- | --- |
| 0.3.0 手动安装 → 检测到 0.3.1 | 227,161,713 字节（整包 216.6 MB） | 下载完退出即自动安装，版本变为 0.3.1 |
| 0.3.2 → 0.3.3（缓存中有同版本安装包） | 836,939 字节（6 段 Range，约 817 KB） | 差分生效，省掉 99.6% 的流量 |

首次更新没有可比对的旧安装包，必然是整包；只要 `%LOCALAPPDATA%\sagent-desktop-updater\installer.exe` 保留着当前版本的安装包，后续更新就走差分。

差分依赖服务端支持**多段 Range**（`bytes=a-b,c-d`）。如果换用其他静态托管，先确认它返回 `206 multipart/byteranges`，否则会退化成整包下载；`release:serve` 已实现该响应。


## 版本规则

版本号写在 `desktop/package.json`，`--bump` 支持 `patch`、`minor`、`major` 或直接给出版本号。预发布版本（如 `0.3.1-beta.1`）也参与比较，因为产品仍以测试版分发。

## 故障排查

| 现象 | 原因 |
| --- | --- |
| 检查更新报 `net::ERR_CONNECTION_REFUSED` | 更新源没启动，或地址端口不对 |
| 提示 `latest.yml not found` | 指向了 `releases/` 根目录，应指向 `releases/latest` 这一层 |
| 下载进度不动 | 静态服务器不支持 Range；用 `release:serve` 或换支持 206 的托管 |
| 安装后版本没变 | 安装程序版本号没变，检查 `package.json` 是否已递增 |
