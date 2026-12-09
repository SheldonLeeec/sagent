/**
 * 给已打包的 exe 与安装包签名。
 *
 * 两种凭据来源，按优先顺序：
 *   1. CSC_LINK（.pfx 路径或 base64）+ CSC_KEY_PASSWORD —— 正式证书走这条；
 *   2. CSC_THUMBPRINT —— 证书已在当前用户证书库里时用它（开发自签就走这条）。
 *
 * 说明：自签名能让签名字段存在，但根证书不在用户的信任列表里，
 * SmartScreen 仍然会警告。要真正消掉警告，只能买 OV/EV 代码签名证书。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

function findSignTool() {
  const base = 'C:\\Program Files (x86)\\Windows Kits\\10\\bin'
  if (!existsSync(base)) return null
  const versions = readdirSync(base).sort().reverse()
  for (const version of versions) {
    const candidate = join(base, version, 'x64', 'signtool.exe')
    if (existsSync(candidate)) return candidate
  }
  return null
}

const signtool = findSignTool()
if (!signtool) {
  console.error('找不到 signtool.exe（需要安装 Windows SDK）。')
  process.exit(1)
}

const args = ['sign', '/fd', 'sha256']
if (process.env.CSC_LINK) {
  args.push('/f', process.env.CSC_LINK)
  if (process.env.CSC_KEY_PASSWORD) args.push('/p', process.env.CSC_KEY_PASSWORD)
} else if (process.env.CSC_THUMBPRINT) {
  args.push('/sha1', process.env.CSC_THUMBPRINT)
} else {
  console.error('没有凭据：设置 CSC_LINK + CSC_KEY_PASSWORD（pfx），或 CSC_THUMBPRINT（证书库）')
  process.exit(1)
}

/* 时间戳：没有它，证书过期后签名会一起失效 */
if (process.env.CSC_TIMESTAMP !== 'none') {
  const server = process.env.CSC_TIMESTAMP || 'http://timestamp.digicert.com'
  args.push('/tr', server, '/td', 'sha256')
}

const targets = []
for (const dir of await readdir('.')) {
  if (!/^release/.test(dir)) continue
  const unpacked = join(dir, 'win-unpacked', 'Sagent.exe')
  if (existsSync(unpacked)) targets.push(unpacked)
  for (const file of await readdir(dir)) {
    if (file.toLowerCase().endsWith('.exe') && /setup|sagent/i.test(file)) targets.push(join(dir, file))
  }
}

if (!targets.length) {
  console.error('没有找到待签名的文件：先 npm run app:pack')
  process.exit(1)
}

for (const target of targets) {
  const info = await stat(target)
  const result = spawnSync(signtool, [...args, target], { encoding: 'utf8' })
  const ok = result.status === 0
  console.log(`${ok ? '✓' : '✗'} ${target}（${(info.size / 1024 / 1024).toFixed(1)}MB）`)
  if (!ok) console.log((result.stdout + result.stderr).trim().split('\n').slice(0, 4).join('\n'))
}
