/**
 * 工具层断言：路径监狱、写入权限、HTML 转文本。
 * 路径逃逸是这一层唯一的高危项，必须钉死。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { globToRegExp, resolveInRoot } from '../server/tools/paths.ts'
import { builtinByName, htmlToText } from '../server/tools/index.ts'

const ctx = (root, fullAccess = false) => ({
  workspaceDir: root,
  fullAccess,
  signal: new AbortController().signal,
})

const tool = (name) => {
  const found = builtinByName.get(name)
  assert.ok(found, `缺少工具 ${name}`)
  return found
}

async function withWorkspace(fn) {
  const root = await mkdtemp(join(tmpdir(), 'sagent-'))
  try {
    await mkdir(join(root, 'src'), { recursive: true })
    await writeFile(join(root, 'src', 'a.ts'), 'export const a = 1\nexport const b = 2\n', 'utf8')
    await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('路径监狱：拒绝 .. 逃逸', () => {
  assert.throws(() => resolveInRoot('D:/work', '../../etc/passwd'))
})

test('路径监狱：允许工作区内路径', () => {
  const inside = resolveInRoot('D:/work', 'src/app.ts')
  assert.match(inside.replace(/\\/g, '/'), /D:\/work\/src\/app\.ts/i)
})

test('glob 模式：* 不跨目录，** 跨目录', () => {
  assert.equal(globToRegExp('src/*.ts').test('src/a.ts'), true)
  assert.equal(globToRegExp('src/*.ts').test('src/deep/a.ts'), false)
  assert.equal(globToRegExp('src/**/*.ts').test('src/deep/a.ts'), true)
})

test('read_file 返回带行号的内容', async () => {
  await withWorkspace(async (root) => {
    const result = await tool('read_file').run({ path: 'src/a.ts' }, ctx(root))
    assert.equal(result.ok, true)
    assert.match(result.content, /^1\| export const a = 1/)
    assert.match(result.content, /2\| export const b = 2/)
  })
})

test('read_file 拒绝工作区之外', async () => {
  await withWorkspace(async (root) => {
    const result = await tool('read_file').run({ path: '../../../etc/passwd' }, ctx(root))
    assert.equal(result.ok, false)
    assert.match(result.content, /工作区之外/)
  })
})

test('grep 命中并给出行号', async () => {
  await withWorkspace(async (root) => {
    const result = await tool('grep').run({ pattern: 'export const b' }, ctx(root))
    assert.equal(result.ok, true)
    assert.match(result.content, /src\/a\.ts:2:/)
  })
})

test('没有完全访问时，写操作被拒并给出可操作提示', async () => {
  await withWorkspace(async (root) => {
    const result = await tool('write_file').run({ path: 'new.txt', content: 'x' }, ctx(root, false))
    assert.equal(result.ok, false)
    assert.match(result.content, /完全访问/)
  })
})

test('有完全访问时可以写文件', async () => {
  await withWorkspace(async (root) => {
    const result = await tool('write_file').run({ path: 'new.txt', content: 'hello' }, ctx(root, true))
    assert.equal(result.ok, true)
    assert.equal(await readFile(join(root, 'new.txt'), 'utf8'), 'hello')
  })
})

test('edit_file 要求 find 唯一命中', async () => {
  await withWorkspace(async (root) => {
    const dup = await tool('edit_file').run(
      { path: 'src/a.ts', find: 'export const', replace: 'const' },
      ctx(root, true),
    )
    assert.equal(dup.ok, false)
    assert.match(dup.content, /命中多处/)

    const one = await tool('edit_file').run(
      { path: 'src/a.ts', find: 'export const b = 2', replace: 'export const b = 3' },
      ctx(root, true),
    )
    assert.equal(one.ok, true)
    assert.match(await readFile(join(root, 'src/a.ts'), 'utf8'), /b = 3/)
  })
})

test('HTML 转文本：去脚本样式、保留段落', () => {
  const text = htmlToText('<style>a{}</style><p>第一段</p><script>bad()</script><p>第二段</p>')
  assert.match(text, /第一段/)
  assert.match(text, /第二段/)
  assert.doesNotMatch(text, /bad\(\)/)
})

test('工作区目录还没建时，. 不算越界，但要说清「目录不存在」', async () => {
  const root = join(await mkdtemp(join(tmpdir(), 'sagent-tools-')), 'not-yet')
  try {
    /* 路径校验：根目录本身合法（否则新建工作区连列目录都做不到） */
    assert.equal(resolveInRoot(root, '.'), root)

    const result = await tool('list_dir').run({ path: '.' }, ctx(root))
    assert.equal(result.ok, false)
    assert.match(result.content, /还不存在/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('run_command：带引号的命令必须真拿到输出（Windows 上曾被静默吞掉）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-cmd-'))
  try {
    const exec = tool('run_command')
    const result = await exec.run({ command: 'node -e "console.log(1+1)"' }, ctx(dir, true))
    assert.equal(result.ok, true, '退出码应该是 0')
    /* 关键：不是「退出码 0 但没有输出」——那种静默失败比报错更糟，
       模型会以为命令成功了，然后基于「没有输出」做判断 */
    assert.match(result.content, /2/, `应该拿到 2，实际：${result.content.slice(0, 120)}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('run_command：&& 与管道不被引号修复弄坏', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sagent-cmd-'))
  try {
    const exec = tool('run_command')
    const chained = await exec.run({ command: 'echo one && echo two' }, ctx(dir, true))
    assert.match(chained.content, /one/)
    assert.match(chained.content, /two/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ---------- run_script：一步执行，不留垃圾 ---------- */

test('run_script：写临时文件、执行、返回输出、跑完删掉', async () => {
  await withWorkspace(async (root) => {
    const result = await tool('run_script').run({
      language: 'node',
      code: 'console.log("hello from script", 1 + 1)',
    }, ctx(root, true))

    assert.equal(result.ok, true)
    assert.match(result.content, /hello from script 2/)
    assert.match(result.content, /exit 0/)

    /* 临时目录里不该留东西 */
    const { readdir } = await import('node:fs/promises')
    const left = await readdir(join(root, '.sagent', 'tmp')).catch(() => [])
    assert.deepEqual(left, [])
  })
})

test('run_script：没有完全访问权限就拒绝', async () => {
  await withWorkspace(async (root) => {
    const result = await tool('run_script').run({ language: 'node', code: 'console.log(1)' }, ctx(root, false))
    assert.equal(result.ok, false)
    assert.match(result.content, /权限|完全访问/)
  })
})

test('run_script：脚本报错时 ok=false，但输出照样带回来', async () => {
  await withWorkspace(async (root) => {
    const result = await tool('run_script').run({
      language: 'node',
      code: 'console.error("boom"); process.exit(3)',
    }, ctx(root, true))
    assert.equal(result.ok, false)
    assert.match(result.content, /exit 3/)
    assert.match(result.content, /boom/)
  })
})
