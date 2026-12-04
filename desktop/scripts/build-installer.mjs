import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'win32' || process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) !== 24) {
  throw new Error('Windows x64 installer staging requires an x64 Node.js 24 build host')
}

// 该脚本位于 desktop/scripts/，桌面工程目录在上一级。
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(desktop, '..')
const sourceApp = join(repo, 'app')
const electron = join(desktop, 'node_modules', 'electron', 'dist')
const output = join(repo, 'releases', 'build')
const feedUrl = process.env.SAGENT_UPDATE_URL || 'http://127.0.0.1:4319/latest'

if (!existsSync(join(sourceApp, 'dist', 'index.html')) || !existsSync(join(electron, 'electron.exe'))) {
  throw new Error('Build the app and initialize Electron with the desktop smoke test before packaging')
}

// 打包前清掉上一次的输出，避免旧安装包混进本次产物。
// 先改名挪开再删：某些目录守护软件会拒绝一次性删除上万个小文件。
function clean(dir) {
  if (!existsSync(dir)) return
  const aside = `${dir}.old-${Date.now()}`
  try {
    renameSync(dir, aside)
  } catch (error) {
    console.warn(`无法移开 ${dir}：${error.message}`)
    return
  }
  try {
    rmSync(aside, { recursive: true, force: true })
  } catch (error) {
    console.warn(`清理 ${aside} 失败，可稍后手动删除：${error.message}`)
  }
}
clean(output)
// 暂存放系统临时目录：即使清理失败也不会在工作区里堆出几百 MB 的 release-stage-*。
const stage = mkdtempSync(join(tmpdir(), 'sagent-stage-'))

try {
  const stagedApp = join(stage, 'app')
  mkdirSync(stagedApp, { recursive: true })
  for (const name of ['dist', 'server', 'src', 'package.json', 'package-lock.json']) {
    cpSync(join(sourceApp, name), join(stagedApp, name), { recursive: true })
  }

  const { packages } = JSON.parse(readFileSync(join(sourceApp, 'package-lock.json'), 'utf8'))
  for (const [path, meta] of Object.entries(packages)) {
    // The npm install step already places the selected OpenCode executable in opencode-ai/bin.
    if (!path || meta.dev || basename(path).startsWith('opencode-windows-')) continue
    const from = join(sourceApp, path)
    if (!existsSync(from)) {
      if (meta.optional || meta.devOptional) continue
      throw new Error(`Missing app dependency: ${path}`)
    }
    cpSync(from, join(stagedApp, path), {
      recursive: true,
      filter: (entry) => {
        if (['node_modules', '.cache'].includes(basename(entry))) return false
        if (basename(path) !== 'better-sqlite3') return true
        const part = relative(from, entry).split(sep).join('/')
        return !part || ['package.json', 'LICENSE', 'lib', 'build', 'build/Release',
          'build/Release/better_sqlite3.node'].includes(part) || part.startsWith('lib/')
      },
    })
  }

  for (const required of ['opencode-ai/bin/opencode.exe', 'better-sqlite3/build/Release/better_sqlite3.node']) {
    if (!existsSync(join(stagedApp, 'node_modules', required))) throw new Error('Missing packaged Windows executable: ' + required)
  }

  const nodeVersion = process.versions.node
  const licenseUrl = `https://raw.githubusercontent.com/nodejs/node/v${nodeVersion}/LICENSE`
  const bundledLicense = join(desktop, 'licenses', `node-v${nodeVersion}-LICENSE.txt`)
  if (existsSync(bundledLicense)) cpSync(bundledLicense, join(stage, 'NODE-LICENSE.txt'))
  else {
    const response = await fetch(licenseUrl, { signal: AbortSignal.timeout(30000) })
    if (!response.ok) throw new Error(`Could not download Node.js license: HTTP ${response.status}`)
    writeFileSync(join(stage, 'NODE-LICENSE.txt'), await response.text())
  }
  cpSync(process.execPath, join(stage, 'node.exe'))
  cpSync(join(desktop, 'backend.mjs'), join(stage, 'backend.mjs'))
  writeFileSync(join(stage, 'runtime.json'), JSON.stringify({
    node: nodeVersion,
    nodeSha256: createHash('sha256').update(readFileSync(process.execPath)).digest('hex'),
    os: 'windows-x64',
  }, null, 2))

  const { Arch, build, Platform } = await import('electron-builder')
  const artifacts = await build({
    projectDir: desktop,
    targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
    publish: 'never',
    config: {
      appId: 'com.sheldonleeec.sagent',
      productName: 'Sagent',
      electronDist: electron,
      npmRebuild: false,
      directories: { output },
      files: ['main.cjs', 'preload.cjs', 'updater.cjs', 'credentials.cjs', 'package.json', 'scripts/*.cjs'],
      extraResources: [{ from: stage, to: 'runtime' }],
      win: { signAndEditExecutable: false },
      // 更新源写进 resources/app-update.yml；运行期可用环境变量或设置界面覆盖。
      publish: [{ provider: 'generic', url: feedUrl }],
      nsis: {
        artifactName: 'Sagent-Setup-${version}-${arch}.${ext}',
        oneClick: false,
        perMachine: false,
        allowToChangeInstallationDirectory: true,
        createDesktopShortcut: true,
        shortcutName: 'Sagent',
        deleteAppDataOnUninstall: false,
      },
    },
  })
  console.log(artifacts.join('\n'))
} finally {
  // 之前每次构建都会在 desktop/ 下堆积一个几百 MB 的 release-stage-*，这里改成一结束就清。
  clean(stage)
}
