/**
 * 生成更新清单：把安装包变成 latest.json（版本 + 文件名 + sha256 + 大小）。
 *
 * 用法：
 *   node scripts/make-update-manifest.mjs "release-app2/Sagent Setup 0.1.0.exe"
 *   node scripts/make-update-manifest.mjs --notes "修了贴图与收口"
 *
 * 产物写在安装包旁边：latest.json。把它和 exe 一起丢到任意静态目录，
 * 再让客户端指向那个目录即可（设置见 update.json 的 feedUrl）。
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const args = process.argv.slice(2)
const notesIndex = args.indexOf('--notes')
const notes = notesIndex >= 0 ? args[notesIndex + 1] ?? '' : ''
const file = args.find((item, index) => !item.startsWith('--') && index !== notesIndex + 1)

if (!file) {
  console.error('用法：node scripts/make-update-manifest.mjs <安装包路径> [--notes "更新说明"]')
  process.exit(1)
}

const pkg = JSON.parse(await readFile('package.json', 'utf8'))

const sha256 = await new Promise((resolve, reject) => {
  const hash = createHash('sha256')
  createReadStream(file)
    .on('data', (chunk) => hash.update(chunk))
    .on('error', reject)
    .on('end', () => resolve(hash.digest('hex')))
})

const info = await stat(file)
const manifest = {
  version: pkg.version,
  file: basename(file),
  sha256,
  size: info.size,
  notes,
  releasedAt: new Date().toISOString(),
}

const out = join(dirname(file), 'latest.json')
await writeFile(out, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')

console.log(`已写入 ${out}`)
console.log(`  版本 ${manifest.version} · ${(manifest.size / 1024 / 1024).toFixed(1)}MB · ${manifest.sha256.slice(0, 12)}…`)
