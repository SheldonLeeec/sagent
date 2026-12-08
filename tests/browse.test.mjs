import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browseDirectory } from '../server/browse.ts'

/**
 * 目录浏览：只列目录、按名字排序、父级正确、非法输入明确报错。
 *
 * 这是「选文件夹」的主路径 —— 不依赖系统弹窗，后台启动的服务也能用。
 */

test('列目录：只出文件夹，按名字排序，文件不出现在列表里', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-browse-'))
  try {
    await mkdir(join(root, 'zeta'))
    await mkdir(join(root, 'alpha'))
    await mkdir(join(root, '中文目录'))
    await writeFile(join(root, 'notes.md'), '# hi', 'utf8')

    const listing = await browseDirectory(root)
    assert.equal(listing.path, root)
    assert.deepEqual(listing.dirs.map((item) => item.name), ['alpha', 'zeta', '中文目录'])
    assert.ok(listing.dirs.every((item) => item.path.startsWith(root)))
    assert.equal(listing.parent, join(root, '..'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('空路径：Windows 列盘符，不报错', async () => {
  const listing = await browseDirectory('')
  if (process.platform === 'win32') {
    assert.ok(listing.drives.length > 0, '至少应该有一个盘符')
    assert.ok(listing.drives.every((item) => /^[A-Z]:\\$/.test(item.path)))
  } else {
    assert.ok(listing.path)
  }
})

test('不存在的目录：明确报错，不返回空列表', async () => {
  await assert.rejects(() => browseDirectory('D:/__sagent_不存在__'), /不存在/)
})

test('指向文件：拒绝，而不是当成目录列', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sagent-browse2-'))
  try {
    const file = join(root, 'a.txt')
    await writeFile(file, 'x', 'utf8')
    await assert.rejects(() => browseDirectory(file), /不是一个目录/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('相对路径：拒绝，避免把服务的 cwd 当成用户选的目录', async () => {
  await assert.rejects(() => browseDirectory('some/relative/path'), /绝对路径/)
})
