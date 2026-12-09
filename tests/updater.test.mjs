import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkForUpdate, compareVersions, downloadUpdate } from '../desktop/updater.cjs'

/** 自动更新：版本比较、清单校验、哈希不符必须拒绝 */

test('版本比较：按数字段，不按字符串', () => {
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('0.1.0', '0.1.1'), -1)
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0)
  /* 预发布小于正式版 */
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0'), -1)
})

const manifest = {
  version: '0.2.0',
  file: 'Sagent Setup 0.2.0.exe',
  sha256: 'a'.repeat(64),
  size: 10,
}

const fakeFeed = (body, status = 200) => async (url) => ({
  ok: status === 200,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
  body: null,
  url,
})

test('检查更新：新版可用 / 已是最新', async () => {
  const newer = await checkForUpdate({
    feedUrl: 'https://example.com/updates',
    currentVersion: '0.1.0',
    fetchImpl: fakeFeed(manifest),
  })
  assert.equal(newer.available, true)
  assert.match(newer.reason, /0\.2\.0/)

  const same = await checkForUpdate({
    feedUrl: 'https://example.com/updates',
    currentVersion: '0.2.0',
    fetchImpl: fakeFeed(manifest),
  })
  assert.equal(same.available, false)
})

test('检查更新：清单缺字段要报错，不能当成「没有更新」', async () => {
  await assert.rejects(
    () => checkForUpdate({ feedUrl: 'https://x', currentVersion: '0.1.0', fetchImpl: fakeFeed({ version: '1.0.0' }) }),
    /缺少 version 或 file/,
  )
})

test('下载：哈希不符必须删掉文件并报错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-update-'))
  try {
    const body = new TextEncoder().encode('not-the-real-installer')
    const wrong = createHash('sha256').update('other').digest('hex')
    const fetchImpl = async (url) => {
      if (url.endsWith('latest.json')) return { ok: true, status: 200, json: async () => ({ ...manifest, sha256: wrong, size: body.length }) }
      return {
        ok: true,
        status: 200,
        body: new ReadableStream({ start(controller) { controller.enqueue(body); controller.close() } }),
      }
    }

    await assert.rejects(
      () => downloadUpdate({ manifest: { ...manifest, sha256: wrong, size: body.length, base: 'https://x' }, destDir: dir, fetchImpl }),
      /校验失败/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('下载：没有 sha256 直接拒绝', async () => {
  await assert.rejects(
    () => downloadUpdate({ manifest: { ...manifest, sha256: '', base: 'https://x' }, destDir: tmpdir() }),
    /没有提供合法的 sha256/,
  )
})

test('下载：成功时文件内容完整', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-update-'))
  try {
    const body = new TextEncoder().encode('installer-bytes')
    const sha256 = createHash('sha256').update(body).digest('hex')
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({ start(controller) { controller.enqueue(body); controller.close() } }),
    })

    const saved = await downloadUpdate({
      manifest: { ...manifest, sha256, size: body.length, base: 'https://x' },
      destDir: dir,
      fetchImpl,
    })
    assert.equal(saved.bytes, body.length)
    assert.equal((await readFile(saved.file)).toString(), 'installer-bytes')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
