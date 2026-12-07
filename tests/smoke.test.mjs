/**
 * 冒烟测试：像用户那样把服务真的跑起来。
 *
 * 这一层专治「tsc 过了但跑不起来」——比如 Node 的 strip-only 模式
 * 不支持 TS 参数属性，类型检查完全看不出来。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const entry = fileURLToPath(new URL('../server/index.ts', import.meta.url))

const waitForHealth = async (base, timeoutMs = 15_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${base}/api/health`)
      if (response.ok) return await response.json()
    } catch {
      /* 还没起来，继续等 */
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('服务在超时内没有起来')
}

test('冷启动：进程能起来、健康检查通、能正常退出', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'sagent-smoke-'))
  const port = 21000 + Math.floor(Math.random() * 2000)

  const child = spawn(process.execPath, ['--experimental-strip-types', entry], {
    env: { ...process.env, PORT: String(port), SAGENT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })

  try {
    const health = await waitForHealth(`http://127.0.0.1:${port}`)
    assert.equal(health.ok, true)
    assert.equal(health.protocol, 1)

    const providers = await (await fetch(`http://127.0.0.1:${port}/api/providers`)).json()
    assert.ok(providers.providers.some((item) => item.id === 'deepseek'))
  } catch (error) {
    throw new Error(`${error.message}\n--- stderr ---\n${stderr}`)
  } finally {
    child.kill()
    await new Promise((resolve) => child.on('exit', resolve))
    await rm(dataDir, { recursive: true, force: true })
  }
})
