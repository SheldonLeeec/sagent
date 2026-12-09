/**
 * 一条命令起前后端，并看住它们：谁挂了 1 秒后自动拉起。
 *
 * 之前分开起两个服务，一觉醒来前端没了、后端也没了，浏览器就是「打不开」。
 * 这个脚本不解决「机器重启」，但至少进程崩了会自己回来。
 *
 * 用法：npm run dev:all      （Ctrl+C 一起停）
 */

import { spawn } from 'node:child_process'

const children = new Map()
let stopping = false

function start(name, args) {
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    env: process.env,
  })
  children.set(name, child)

  const prefix = (chunk) => String(chunk).split('\n').filter(Boolean).map((line) => `[${name}] ${line}`).join('\n')
  child.stdout.on('data', (chunk) => process.stdout.write(prefix(chunk) + '\n'))
  child.stderr.on('data', (chunk) => process.stderr.write(prefix(chunk) + '\n'))

  child.on('exit', (code) => {
    children.delete(name)
    if (stopping) return
    console.log(`[${name}] 退出（code ${code}），1 秒后重启`)
    setTimeout(() => {
      if (stopping) return
      if (name === 'api') start(name, ['--experimental-strip-types', 'server/index.ts'])
      else start(name, ['node_modules/vite/bin/vite.js'])
    }, 1000)
  })
}

start('api', ['--experimental-strip-types', 'server/index.ts'])
start('web', ['node_modules/vite/bin/vite.js'])

const stop = () => {
  stopping = true
  for (const child of children.values()) child.kill()
  setTimeout(() => process.exit(0), 200)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
