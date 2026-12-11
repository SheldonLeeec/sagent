/**
 * 给已安装的桌面版打补丁：编译 → 覆盖 → 提示重启。
 *
 * 为什么可以这么干：electron-builder 把 `build/`（服务端）和 `dist/`（前端）
 * 放进了 `resources/app.asar.unpacked/`，那是**普通文件目录**，不是 asar 里的只读区。
 * 所以只改服务端/前端时，替换这两个目录 + 重启应用就够了，不必重打安装包。
 *
 * 什么时候**必须**重新打包（`npm run app:pack`）：
 *   - 改了 `desktop/main.cjs` 或 `desktop/updater.cjs`（它们在 asar 里）
 *   - 加了新依赖（node_modules 要重新装/重编）
 *   - 要分发给别人（NSIS 安装包 + latest.json）
 *
 * 用法：node scripts/patch-app.mjs [--dir=release-app5] [--skip-build]
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const args = process.argv.slice(2)
const dirArg = args.find((item) => item.startsWith('--dir='))
const skipBuild = args.includes('--skip-build')

/**
 * 正在运行的那个 Sagent 在哪。
 *
 * 为什么先看进程：应用可以从任意目录启动（拷一份到别处跑、绿色版、旧安装目录）。
 * 补丁打到「最新的 release-app」而用户跑的是另一份，就会出现
 * 「明明修了却没生效」—— 这件事已经发生过一次，不能再靠猜。
 */
function runningApp() {
  try {
    const exe = execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      '(Get-Process Sagent -ErrorAction SilentlyContinue | Select-Object -First 1).Path',
    ], { encoding: 'utf8' }).trim()
    if (!exe) return null
    const root = dirname(exe)
    const unpacked = join(root, 'resources', 'app.asar.unpacked')
    return { root, unpacked }
  } catch {
    return null
  }
}

/**
 * 桌面快捷方式指向的那一份 —— 也就是用户真正在双击的那个。
 *
 * 这条排在 release-appN 之前是有原因的：release-appN 是打包中间产物，
 * 用户装完就把 exe 拷到别处（sagent_download）在用了。补丁打到中间产物上，
 * 用户看到的是「明明修了却没生效」—— 这件事已经发生过一次。
 */
async function installedApp() {
  for (const name of ['sagent_download', 'Sagent', 'sagent']) {
    const unpacked = join(name, 'resources', 'app.asar.unpacked')
    if (await stat(unpacked).then(() => true).catch(() => false)) return { root: name, unpacked }
  }
  return null
}

/**
 * 找最新的 release-appN：按目录名里的数字排，不按时间（时间会被复制/解压打乱）。
 *
 * 必须验 dist/index.html 在 —— 删到一半的目录会只剩 app.asar，
 * 挑中它等于把补丁打进一个空壳，而且不会报错。
 */
async function newestRelease() {
  const entries = await readdir('.', { withFileTypes: true })
  const candidates = entries
    .filter((entry) => entry.isDirectory() && /^release-app\d+$/.test(entry.name))
    .map((entry) => ({ name: entry.name, version: Number(entry.name.replace('release-app', '')) }))
    .sort((left, right) => right.version - left.version)
  for (const candidate of candidates) {
    const unpacked = join(candidate.name, 'win-unpacked', 'resources', 'app.asar.unpacked')
    if (!existsSync(join(unpacked, 'dist', 'index.html'))) continue
    return { root: candidate.name, unpacked }
  }
  return null
}

/** 一个目录可能是「装好的应用」（resources/ 直接在根下），也可能是 electron-builder 的 win-unpacked */
function unpackedOf(root) {
  const candidates = [join(root, 'resources', 'app.asar.unpacked'), join(root, 'win-unpacked', 'resources', 'app.asar.unpacked')]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

const target = dirArg
  ? { root: dirArg.slice(6), unpacked: unpackedOf(dirArg.slice(6)) }
  : runningApp() ?? await installedApp() ?? await newestRelease()

if (!target) {
  console.error('[patch] 没找到正在运行的应用，也没有装好的目录（sagent_download / release-appN）')
  process.exit(1)
}

if (await stat(target.unpacked).then(() => true).catch(() => false) === false) {
  console.error(`[patch] ${target.root} 下没有 resources/app.asar.unpacked，不像一个装好的应用`)
  process.exit(1)
}
console.log(`[patch] 目标：${target.root}`)

if (!skipBuild) {
  console.log('[patch] 编译服务端与前端…')
  execFileSync('npm', ['run', 'build:server'], { stdio: 'inherit', shell: true })
  execFileSync('npm', ['run', 'build'], { stdio: 'inherit', shell: true })
}

for (const folder of ['build', 'dist']) {
  const from = join(folder)
  const to = join(target.unpacked, folder)
  await stat(from).catch(() => {
    console.error(`[patch] 缺少 ${folder}/，先编译（去掉 --skip-build）`)
    process.exit(1)
  })
  await rm(to, { recursive: true, force: true })
  await cp(from, to, { recursive: true })
  console.log(`[patch] 已替换 ${to}`)
}

console.log(`\n[patch] ${target.root} 已更新。`)
console.log('[patch] 现在把 Sagent 完全退出（任务管理器里不要留进程）再打开，新代码才生效。')
console.log('[patch] 如果改的是 desktop/main.cjs、updater.cjs 或依赖，这条命令不够 —— 要 npm run app:pack。')
