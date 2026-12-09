/**
 * 自动更新：检查 → 下载 → 校验 → 静默安装。
 *
 * 为什么不用 electron-updater：它要求把发布配置写进构建产物、默认走 GitHub/私有源，
 * 而这里的更新源可能只是一个内网静态目录。自己实现协议反而更小：
 *   <feedUrl>/latest.json  { version, file, sha256, size, notes }
 *   <feedUrl>/<file>       安装包本体
 *
 * 三件必须做对的事：
 * 1. 版本比较不能靠字符串（0.10.0 > 0.9.0，但按字典序是反的）；
 * 2. 下载完必须校验 sha256 —— 半截文件装上去就是一个坏掉的软件；
 * 3. 安装必须静默（/S）并先退出应用，否则 NSIS 会因为文件占用失败。
 *
 * 这个文件不 require('electron')，纯 Node 就能跑，方便测试。
 */

const { createHash } = require('node:crypto')
const { createWriteStream } = require('node:fs')
const { mkdir, readFile, rm, stat } = require('node:fs/promises')
const path = require('node:path')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')

/** 数字段比较；预发布后缀（-beta.1）视为更小 */
function compareVersions(left, right) {
  const split = (value) => {
    const [core, pre = ''] = String(value).replace(/^v/i, '').split('-')
    return { parts: core.split('.').map((item) => Number(item) || 0), pre }
  }
  const a = split(left)
  const b = split(right)
  const length = Math.max(a.parts.length, b.parts.length)
  for (let index = 0; index < length; index += 1) {
    const x = a.parts[index] ?? 0
    const y = b.parts[index] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  if (a.pre === b.pre) return 0
  if (!a.pre) return 1
  if (!b.pre) return -1
  return a.pre > b.pre ? 1 : -1
}

async function readManifest(feedUrl, fetchImpl = fetch) {
  const base = String(feedUrl ?? '').replace(/\/+$/, '')
  if (!base) throw new Error('没有配置更新源')
  const response = await fetchImpl(`${base}/latest.json`, { cache: 'no-store' })
  if (!response.ok) throw new Error(`更新源返回 ${response.status}（${base}/latest.json）`)
  const manifest = await response.json()
  if (!manifest || typeof manifest.version !== 'string' || typeof manifest.file !== 'string') {
    throw new Error('latest.json 缺少 version 或 file')
  }
  return { ...manifest, base }
}

/** 检查是否有新版本；返回 { available, manifest, reason } */
async function checkForUpdate({ feedUrl, currentVersion, fetchImpl = fetch }) {
  const manifest = await readManifest(feedUrl, fetchImpl)
  const diff = compareVersions(manifest.version, currentVersion)
  return {
    available: diff > 0,
    manifest,
    reason: diff > 0
      ? `发现新版本 ${manifest.version}（当前 ${currentVersion}）`
      : `已是最新（${currentVersion}）`,
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = require('node:fs').createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * 下载安装包到 destDir，边下边算哈希。
 * 没有 sha256 的清单直接拒绝 —— 宁可装不上，也不装一个来路不明的 exe。
 */
async function downloadUpdate({ manifest, destDir, fetchImpl = fetch, onProgress }) {
  if (!manifest.sha256 || !/^[a-f0-9]{64}$/i.test(manifest.sha256)) {
    throw new Error('latest.json 没有提供合法的 sha256，拒绝下载')
  }

  await mkdir(destDir, { recursive: true })
  const dest = path.join(destDir, path.basename(manifest.file))
  await rm(dest, { force: true })

  const url = `${manifest.base}/${encodeURIComponent(manifest.file)}`
  const response = await fetchImpl(url)
  if (!response.ok) throw new Error(`下载安装包失败：HTTP ${response.status}`)
  if (!response.body) throw new Error('下载响应没有内容')

  const hash = createHash('sha256')
  let received = 0
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk)
      received += chunk.length
      if (onProgress) onProgress(received, manifest.size ?? 0)
      callback(null, chunk)
    },
  })

  await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(dest))
  const digest = hash.digest('hex')
  if (digest.toLowerCase() !== manifest.sha256.toLowerCase()) {
    await rm(dest, { force: true })
    throw new Error(`校验失败：期望 ${manifest.sha256.slice(0, 12)}…，实际 ${digest.slice(0, 12)}…`)
  }

  const size = (await stat(dest)).size
  if (manifest.size && size !== manifest.size) {
    await rm(dest, { force: true })
    throw new Error(`文件大小不符：期望 ${manifest.size}，实际 ${size}`)
  }

  return { file: dest, bytes: size, sha256: digest }
}

module.exports = { compareVersions, readManifest, checkForUpdate, downloadUpdate }
