import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

// 一条命令产出可更新的发布包：
//   npm --prefix desktop run release            当前版本
//   npm --prefix desktop run release -- --bump patch
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repo = resolve(desktop, '..')
const releases = join(repo, 'releases')
const buildDir = join(releases, 'build')
const args = process.argv.slice(2)
const bump = args.includes('--bump') ? args[args.indexOf('--bump') + 1] : ''
const keepUnpacked = args.includes('--keep-unpacked')

const pkgFile = join(desktop, 'package.json')
const lockFile = join(desktop, 'package-lock.json')
const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
const version = bump ? bumpVersion(pkg.version, bump) : pkg.version
if (bump) writeVersion(version)

function bumpVersion(current, kind) {
  if (/^\d+\.\d+\.\d+/.test(kind)) return kind
  const [main, pre] = String(current).split('-')
  const parts = main.split('.').map(Number)
  if (kind === 'major') return `${parts[0] + 1}.0.0`
  if (kind === 'minor') return `${parts[0]}.${parts[1] + 1}.0`
  if (kind === 'patch') return pre ? `${parts[0]}.${parts[1]}.${parts[2]}` : `${parts[0]}.${parts[1]}.${parts[2] + 1}`
  throw new Error(`未知的版本递增方式：${kind}`)
}

function writeVersion(next) {
  const nextPkg = { ...pkg, version: next }
  writeFileSync(pkgFile, JSON.stringify(nextPkg, null, 2) + '\n')
  if (existsSync(lockFile)) {
    const lock = JSON.parse(readFileSync(lockFile, 'utf8'))
    lock.version = next
    if (lock.packages && lock.packages['']) lock.packages[''].version = next
    writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n')
  }
  console.log(`版本 ${pkg.version} → ${next}`)
}

function run(command, commandArgs, shell = false) {
  // shell 只给 npm 用：Windows 上 npm 是 .cmd；node 直接用绝对路径，避免带空格的路径被拆开。
  const result = spawnSync(command, commandArgs, { cwd: repo, stdio: 'inherit', shell })
  if (result.status !== 0) throw new Error(`${command} ${commandArgs.join(' ')} 失败，退出码 ${result.status}`)
}

function hash(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase()
}

function place(from, to) {
  // 用硬链接避免同一份 226 MB 安装包在 releases 下存两遍；跨卷或权限不足时退回复制。
  try {
    linkSync(from, to)
  } catch {
    copyFileSync(from, to)
  }
}

console.log(`发布 Sagent ${version}`)
run('npm', ['--prefix', 'app', 'run', 'build'], true)
run(process.execPath, [join(desktop, 'scripts', 'build-installer.mjs')])

const produced = readdirSync(buildDir)
// 只认本次版本的确切文件名，避免上一次构建残留的安装包被当成本次产物。
const installer = `Sagent-Setup-${version}-x64.exe`
const blockmap = `${installer}.blockmap`
const metadata = 'latest.yml'
if (![installer, blockmap, metadata].every((name) => produced.includes(name))) {
  throw new Error(`构建产物不完整，${buildDir} 只有：${produced.join(', ')}`)
}

const versionDir = join(releases, `v${version}`)
const latestDir = join(releases, 'latest')
for (const dir of [versionDir, latestDir]) {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    throw new Error(`无法清理 ${dir}，请先关闭占用该目录的进程`)
  }
}
mkdirSync(versionDir, { recursive: true })
mkdirSync(latestDir, { recursive: true })

for (const name of [installer, blockmap, metadata]) {
  place(join(buildDir, name), join(versionDir, name))
  place(join(buildDir, name), join(latestDir, name))
}
writeFileSync(join(versionDir, 'release.json'), JSON.stringify({
  version,
  installer,
  bytes: statSync(join(versionDir, installer)).size,
  sha256: hash(join(versionDir, installer)),
  built: new Date().toISOString(),
}, null, 2))

if (!keepUnpacked) {
  try {
    rmSync(buildDir, { recursive: true, force: true })
  } catch {
    console.warn(`releases/build 未能清空，可手动删除后重试：${buildDir}`)
  }
}

const size = (statSync(join(versionDir, installer)).size / 1048576).toFixed(1)
console.log('')
console.log(`完成 Sagent ${version}`)
console.log(`  安装包  releases/v${version}/${installer}  ${size} MB`)
console.log(`  SHA-256 ${hash(join(versionDir, installer))}`)
console.log(`  更新源  releases/latest/latest.yml`)
console.log('')
console.log('下一步：')
console.log('  npm --prefix desktop run release:serve   启动本机更新源（默认 http://127.0.0.1:4319/latest）')
console.log('  或在「角色与 API 设置 → 更新」里把更新源指向该地址')
