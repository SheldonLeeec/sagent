import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { killTree, sandboxEnv } from '../sandbox.ts'
import { resolveInRoot } from '../tools/paths.ts'
import type { Tool } from '../tools/index.ts'

/**
 * 技能库：把「这套步骤以后还会用到」沉淀成一个小工具。
 *
 * 为什么不是「让模型写脚本、然后记住路径」：脚本散在工作区里，下次检索不到，
 * 也没有统一的入参约定和失败边界。这里的技能有固定形状 ——
 * 一个目录 + SKILL.md（name / when / params）+ run.mjs（run / selftest），
 * 注册成 `skill__<名字>` 后，模型在工具表里直接看得见。
 *
 * 存放位置是工作区内的 `.sagent/skills`，不是项目根：
 * - 技能是本地经验，跟着工作区走，换项目不会串；
 * - `.sagent` 是隐藏目录，`walk()` 会跳过，所以不会出现在「文件概览」里撑大提示词。
 *
 * 刻意不做的事：不扫全局目录、不做依赖解析、不热加载进程外插件。
 * 技能就是一段 Node 代码 + 一份声明，边界清楚，坏了也好删。
 */

export const SKILLS_DIR = '.sagent/skills'
export const TOOL_PREFIX = 'skill__'

/** when 要进提示词目录，太长会把别的技能挤掉 */
const MAX_WHEN = 200
/** 名字会成为工具名，必须能被稳定解析：小写字母开头，分隔符不重复、不在首尾 */
const NAME_RE = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/
const MAX_CODE = 100_000
const CATALOG_ITEMS = 10
const CATALOG_CHARS = 1000
const SELFTEST_TIMEOUT = 30_000
const RUN_TIMEOUT = 60_000
const MAX_OUTPUT = 20_000
const STATS_FILE = '.stats.json'
/** 调用流水：只用来回答「它为什么被停用」，不是业务数据 */
const CALL_LOG = '.calls.jsonl'
const LOG_MAX_BYTES = 128 * 1024
const LOG_KEEP_LINES = 200
/** 连续失败到这个数就自动停用：一次失败是参数错，连着三次是技能本身坏了 */
const DISABLE_AFTER = 3
/**
 * 连续这么多轮运行没被用到，就归档：不进工具表、不进目录，但代码留着。
 *
 * 20 轮是估的：一天几十条消息的工作区，大约一周会自然淘汰掉不再需要的技能。
 * 归档不是删除，设置里点一下就能回来 —— 所以宁可早一点，别让目录被死技能占满。
 */
const ARCHIVE_AFTER = 20

export type SkillStatus = 'active' | 'disabled' | 'archived'

export type SkillHead = {
  name: string
  when: string
  /** 直接当工具的 parameters 用：type: object + properties */
  params: Record<string, unknown>
}

export type SkillEntry = SkillHead & {
  createdAt: number
  /** 被调用次数：目录按它排序，常用的排前面 */
  calls: number
  failures: number
  /** 连续失败次数：成功清零 */
  streak: number
  /** active 正常；disabled 连续失败被停；archived 长期没用，降级但代码还在 */
  status: SkillStatus
  /** 连续多少轮运行没被调用过 */
  idleRuns: number
  lastUsedAt: number
  lastError?: string
}

export type BrokenSkill = { dir: string; error: string }

export type SkillCall = { at: number; name: string; ok: boolean; ms: number; error?: string }

type SkillStat = {
  calls: number
  failures: number
  streak: number
  status: SkillStatus
  idleRuns: number
  lastUsedAt: number
  lastError?: string
}

const emptyStat = (): SkillStat => ({ calls: 0, failures: 0, streak: 0, status: 'active', idleRuns: 0, lastUsedAt: 0 })

const text = (value: unknown) => (typeof value === 'string' ? value : '')

/** 名字既是目录名也是工具名后缀，规则只有一处，读写两边都调它 */
export function checkName(name: string): string | null {
  if (!name) return 'name 缺失'
  if (name.length > 40) return `name 太长（${name.length} 位），上限 40`
  if (!NAME_RE.test(name)) {
    return `name 只能用「小写字母开头，中间用 - 或 _ 连接」的形式（a-z 0-9 - _），例如 rename-by-date；收到：${name}`
  }
  return null
}

/**
 * front-matter 解析。
 *
 * 只认三个键，且刻意不引 YAML 依赖：手写 YAML 解析器是典型的坑（缩进、锚点、引号），
 * 而这里需要的表达能力只有「三个标量 + 一个 JSON」。
 * params 用 JSON 写，可以压成一行，也可以空着值、下面写多行 JSON。
 */
export function parseSkill(input: string): { ok: true; head: SkillHead } | { ok: false; error: string } {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(input)
  if (!block) {
    return { ok: false, error: '缺少 front-matter：第一行要是 ---，写 name / when / params，再用一行 --- 收尾' }
  }

  const fields = new Map<string, string>()
  const lines = block[1].split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const at = line.indexOf(':')
    if (at < 1) return { ok: false, error: `front-matter 里这行看不懂：${line.trim().slice(0, 60)}` }
    const key = line.slice(0, at).trim()
    let value = line.slice(at + 1).trim()
    /* 值为空 = 多行：把后面不带 key 的行都收进来（JSON 里的 "properties": 有缩进，不会误判） */
    if (!value) {
      const rest: string[] = []
      while (i + 1 < lines.length && !/^[A-Za-z][\w-]*\s*:/.test(lines[i + 1])) {
        rest.push(lines[i + 1])
        i += 1
      }
      value = rest.join('\n').trim()
    }
    fields.set(key, value)
  }

  const name = (fields.get('name') ?? '').trim()
  const nameError = checkName(name)
  if (nameError) return { ok: false, error: nameError }

  /* 折成一行：换行会把 front-matter 结构冲掉，而 when 是要拼进提示词的一句话 */
  const when = (fields.get('when') ?? '').replace(/\s+/g, ' ').trim()
  if (when.length < 4) {
    return { ok: false, error: 'when 缺失或太短：要写清「什么时候该用」，例如「当用户要把一批文件按拍摄日期重命名时使用」' }
  }
  if (when.length > MAX_WHEN) return { ok: false, error: `when 太长（${when.length} 字），上限 ${MAX_WHEN}` }

  const raw = fields.get('params') ?? ''
  if (!raw) return { ok: false, error: 'params 缺失：没有入参也要写 {"type":"object","properties":{}}' }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: 'params 不是合法 JSON（要写成一行 JSON，或空值后在下面写多行 JSON）' }
  }
  const normalized = normalizeParams(parsed)
  if (!normalized.ok) return normalized

  return { ok: true, head: { name, when, params: normalized.params } }
}

/** 校验并补全成工具能直接用的 JSON Schema */
export function normalizeParams(input: unknown): { ok: true; params: Record<string, unknown> } | { ok: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'params 要是一个对象（JSON Schema：type: object + properties）' }
  }
  const params = input as Record<string, unknown>
  if (params.type !== undefined && params.type !== 'object') {
    return { ok: false, error: 'params.type 只能是 object —— 工具的入参永远是一个对象' }
  }
  const properties = params.properties
  if (properties !== undefined && (!properties || typeof properties !== 'object' || Array.isArray(properties))) {
    return { ok: false, error: 'params.properties 要是一个对象：参数名 → 该参数的 JSON Schema' }
  }
  const required = params.required
  if (required !== undefined && (!Array.isArray(required) || required.some((item) => typeof item !== 'string'))) {
    return { ok: false, error: 'params.required 要是字符串数组（必填参数名）' }
  }
  /* type/properties 兜底在前，用户给的值在后：允许只写 properties，不必重复 type */
  return { ok: true, params: { type: 'object', properties: {}, ...params } }
}

/** 落盘格式与解析器必须互为逆运算，否则改一次文件就读不回来了 */
export function renderSkill(head: SkillHead): string {
  return [
    '---',
    `name: ${head.name}`,
    `when: ${head.when}`,
    `params: ${JSON.stringify(head.params)}`,
    '---',
    '',
    '<!-- 由 create_skill 生成。run.mjs 必须 export async function run(args) 与 export async function selftest()。 -->',
    '',
  ].join('\n')
}

/**
 * 跑技能代码的子进程外壳。
 *
 * 为什么不直接 `node run.mjs`：那要求每个技能自己写 CLI 解析、自己处理 JSON、自己决定退出码。
 * 外壳固定下来后，技能只需要导出两个函数，入参走 stdin（不受 Windows 引号与长度限制），
 * 退出码语义统一 —— 自测失败就是失败，不用猜。
 *
 * `--input-type=module` 是显式的：工作区的 package.json 可能声明 type，不能让外壳的模块制式随它变。
 */
const RUNNER = String.raw`
import { pathToFileURL } from 'node:url'

const file = process.env.SKILL_FILE
const mode = process.env.SKILL_MODE || 'run'
const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const payload = Buffer.concat(chunks).toString('utf8')

try {
  const mod = await import(pathToFileURL(file).href)
  if (mode === 'selftest') {
    if (typeof mod.selftest !== 'function') throw new Error('技能缺少 selftest 导出：没有自测就不入库')
    await mod.selftest()
    process.stdout.write('selftest ok', () => process.exit(0))
  } else {
    if (typeof mod.run !== 'function') throw new Error('技能缺少 run(args) 导出')
    const out = await mod.run(JSON.parse(payload || '{}'))
    process.stdout.write(typeof out === 'string' ? out : JSON.stringify(out, null, 2), () => process.exit(0))
  }
} catch (error) {
  process.stderr.write(String((error && error.stack) || error), () => process.exit(1))
}
`

type RunOutcome = { ok: boolean; output: string }

/**
 * 起一个子进程跑技能。
 *
 * 环境和 run_command 同一套白名单：子进程拿不到模型密钥。
 * 打包后 process.execPath 是 Electron，ELECTRON_RUN_AS_NODE 让它按 node 跑；
 * 开发时它是 node 本身，这个变量无副作用。
 */
function runSkillFile(input: {
  file: string
  cwd: string
  mode: 'run' | 'selftest'
  args?: Record<string, unknown>
  timeoutMs: number
  signal?: AbortSignal
}): Promise<RunOutcome> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', RUNNER], {
      cwd: input.cwd,
      windowsHide: true,
      env: {
        ...sandboxEnv(),
        ELECTRON_RUN_AS_NODE: '1',
        SKILL_FILE: input.file,
        SKILL_MODE: input.mode,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let output = ''
    let timedOut = false
    const push = (chunk: Buffer) => {
      if (output.length < MAX_OUTPUT) output += chunk.toString('utf8')
    }
    child.stdout.on('data', push)
    child.stderr.on('data', push)
    child.stdin.on('error', () => { /* 子进程提前退出时写 stdin 会 EPIPE，结果以 close 为准 */ })
    child.stdin.end(JSON.stringify(input.args ?? {}))

    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid)
      child.kill('SIGKILL')
    }, input.timeoutMs)
    const onAbort = () => {
      killTree(child.pid)
      child.kill('SIGKILL')
    }
    input.signal?.addEventListener('abort', onAbort, { once: true })

    const settle = (result: RunOutcome) => {
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', onAbort)
      resolvePromise(result)
    }

    child.on('error', (error) => settle({ ok: false, output: `无法启动技能进程：${error.message}` }))
    child.on('close', (code) => {
      const body = output.trim()
      if (timedOut) {
        settle({ ok: false, output: `${body}\n（超过 ${Math.round(input.timeoutMs / 1000)}s 被终止）`.trim() })
        return
      }
      settle({ ok: code === 0, output: body })
    })
  })
}

async function readStats(root: string): Promise<Record<string, SkillStat>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(root, STATS_FILE), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, SkillStat> = {}
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const raw = value as Record<string, unknown>
      /* 老版本只有 calls / lastUsedAt：缺的字段按 0 / false 补齐，不做迁移脚本 */
      const count = (key: string) => {
        const number = Number(raw[key])
        return Number.isFinite(number) && number > 0 ? number : 0
      }
      /* 老版本只有 disabled 布尔：迁移成三态，不写迁移脚本 */
      const status: SkillStatus = raw.status === 'disabled' || raw.status === 'archived'
        ? raw.status
        : raw.disabled === true ? 'disabled' : 'active'
      out[name] = {
        calls: count('calls'),
        failures: count('failures'),
        streak: count('streak'),
        status,
        idleRuns: count('idleRuns'),
        lastUsedAt: count('lastUsedAt'),
        ...(typeof raw.lastError === 'string' && raw.lastError ? { lastError: raw.lastError.slice(0, 300) } : {}),
      }
    }
    return out
  } catch {
    /* 统计丢了不影响调用：目录排序退化成按名字，不是故障 */
    return {}
  }
}

/** 调用流水：追加一条；文件太大就只留最后一段，避免无界增长 */
async function appendCall(root: string, call: SkillCall): Promise<void> {
  const file = join(root, CALL_LOG)
  const size = await stat(file).then((info) => info.size).catch(() => 0)
  if (size > LOG_MAX_BYTES) {
    const kept = (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).slice(-LOG_KEEP_LINES)
    await writeFile(file, kept.length ? `${kept.join('\n')}\n` : '', 'utf8')
  }
  await appendFile(file, `${JSON.stringify(call)}\n`, 'utf8')
}

/** 读最近的调用记录：设置页要显示「上次为什么失败」 */
export async function readCalls(workspaceDir: string, limit = 200): Promise<SkillCall[]> {
  const file = join(skillsRootOf(workspaceDir), CALL_LOG)
  try {
    const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean).slice(-limit)
    const calls: SkillCall[] = []
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as SkillCall
        if (parsed && typeof parsed.name === 'string') calls.push(parsed)
      } catch {
        /* 半行（进程被杀时）跳过，不影响其余记录 */
      }
    }
    return calls
  } catch {
    return []
  }
}

/** 工作区里的技能根目录：读写两侧都用它，避免各拼一次 */
export const skillsRootOf = (workspaceDir: string) => resolve(workspaceDir, SKILLS_DIR)

/** 技能目录本身：名字先过规则，再走路径监狱，两道都要 */
export function skillDirOf(workspaceDir: string, name: string): string {
  const nameError = checkName(name)
  if (nameError) throw new Error(nameError)
  return resolveInRoot(skillsRootOf(workspaceDir), name)
}

/**
 * 改状态：启用 / 停用 / 归档。
 *
 * 停用与归档都不删代码，用户随时能恢复 —— 这是「自动降级」敢自动的前提：
 * 判断错了，点一下就能回来。
 */
export async function setSkillStatus(workspaceDir: string, name: string, status: SkillStatus): Promise<boolean> {
  skillDirOf(workspaceDir, name)
  const root = skillsRootOf(workspaceDir)
  const stats = await readStats(root)
  const current = stats[name] ?? emptyStat()
  stats[name] = status === 'active'
    /* 重新启用时把连败与缺勤清零：否则下一次失败或下一轮运行会立刻又被停用/归档 */
    ? { ...current, status, streak: 0, idleRuns: 0 }
    : { ...current, status }
  await mkdir(root, { recursive: true })
  await writeFile(join(root, STATS_FILE), JSON.stringify(stats), 'utf8')
  return true
}

/** 删除：连目录一起删，统计也清掉 —— 留着统计会让同名新技能继承旧连败 */
export async function removeSkill(workspaceDir: string, name: string): Promise<void> {
  await rm(skillDirOf(workspaceDir, name), { recursive: true, force: true })
  const root = skillsRootOf(workspaceDir)
  const stats = await readStats(root)
  if (stats[name]) {
    delete stats[name]
    await writeFile(join(root, STATS_FILE), JSON.stringify(stats), 'utf8').catch(() => {})
  }
}

/**
 * 扫一遍技能目录。
 *
 * 坏技能不静默丢弃：返回 broken 让目录里能说一句「有 N 个读不出来」，
 * 否则用户会以为技能丢了，而实际是文件写坏了。
 */
export async function scanSkills(workspaceDir: string): Promise<{ skills: SkillEntry[]; broken: BrokenSkill[] }> {
  const root = resolve(workspaceDir, SKILLS_DIR)
  let dirs: string[]
  try {
    const entries = await readdir(root, { withFileTypes: true })
    /* 点开头的是暂存目录（自测通过前就住在这里）与统计文件，不是技能 */
    dirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name).sort()
  } catch {
    /* 目录不存在是正常状态：还没造过技能。存在却读不出来则是故障，要说出来，
       否则用户会以为技能丢了，实际是权限或文件系统的问题 */
    const exists = await stat(root).then(() => true).catch(() => false)
    return { skills: [], broken: exists ? [{ dir: SKILLS_DIR, error: '目录存在但读不出来（权限？）' }] : [] }
  }

  const stats = await readStats(root)
  const skills: SkillEntry[] = []
  const broken: BrokenSkill[] = []

  for (const dir of dirs) {
    try {
      const head = parseSkill(await readFile(join(root, dir, 'SKILL.md'), 'utf8'))
      if (!head.ok) {
        broken.push({ dir, error: head.error })
        continue
      }
      if (head.head.name !== dir) {
        /* 名字是工具名的来源，两处不一致会让「调得到」和「找得到」对不上 */
        broken.push({ dir, error: `SKILL.md 里的 name（${head.head.name}）和目录名（${dir}）不一致` })
        continue
      }
      const code = await stat(join(root, dir, 'run.mjs')).catch(() => null)
      if (!code?.isFile()) {
        broken.push({ dir, error: '缺少 run.mjs' })
        continue
      }
      const stat0 = stats[dir] ?? emptyStat()
      skills.push({
        ...head.head,
        createdAt: code.mtimeMs,
        calls: stat0.calls,
        failures: stat0.failures,
        streak: stat0.streak,
        status: stat0.status,
        idleRuns: stat0.idleRuns,
        lastUsedAt: stat0.lastUsedAt,
        ...(stat0.lastError ? { lastError: stat0.lastError } : {}),
      })
    } catch {
      broken.push({ dir, error: '读不出 SKILL.md' })
    }
  }

  return { skills, broken }
}

export type SkillLibrary = {
  list(): SkillEntry[]
  broken(): BrokenSkill[]
  /** 已入库的技能工具，交给执行循环拼进工具表 */
  tools(): Tool[]
  /** 造技能的入口工具；只应在有写入权限时提供 */
  createTool(): Tool
  /** 系统提示里的技能目录；没有技能时返回空串 */
  catalog(charBudget?: number): string
  refresh(): Promise<void>
}

export async function createSkillLibrary(workspaceDir: string): Promise<SkillLibrary> {
  const root = resolve(workspaceDir, SKILLS_DIR)
  let entries: SkillEntry[] = []
  let brokenList: BrokenSkill[] = []
  let toolMap = new Map<string, Tool>()
  let stats: Record<string, SkillStat> = {}
  /* 统计是串行追加的：并发写同一个文件会互相截断 */
  let statWrite: Promise<void> = Promise.resolve()

  /**
   * 记一次调用，返回「这一次是否刚被停用」。
   *
   * 为什么连败清零放在成功里：技能失败通常是参数或环境变了，
   * 一次成功就说明它还能用，继续累计会把偶发问题变成永久停用。
   *
   * 已知取舍：统计以本轮内存副本为准，若用户在一轮运行中从设置页改了启停，
   * 这次写入可能把它覆盖。单机单用户、run 通常几十秒，接受这个窗口。
   */
  const record = async (name: string, ok: boolean, ms: number, error?: string): Promise<boolean> => {
    const entry = entries.find((item) => item.name === name)
    if (!entry) return false
    const at = Date.now()
    entry.calls += 1
    entry.lastUsedAt = at
    /* 被用到就说明它还活着：归档倒计时归零 */
    entry.idleRuns = 0
    if (ok) {
      entry.streak = 0
    } else {
      entry.failures += 1
      entry.streak += 1
      entry.lastError = (error ?? '').slice(0, 300)
    }
    const justDisabled = !ok && entry.streak >= DISABLE_AFTER && entry.status === 'active'
    if (justDisabled) {
      entry.status = 'disabled'
      /* 立刻从工具表里摘掉：执行循环每一步都会重新取一次工具表，
         留着它会让「已停用」到本轮结束才生效 */
      toolMap.delete(`${TOOL_PREFIX}${name}`)
    }
    stats[name] = {
      calls: entry.calls,
      failures: entry.failures,
      streak: entry.streak,
      status: entry.status,
      idleRuns: entry.idleRuns,
      lastUsedAt: entry.lastUsedAt,
      ...(entry.lastError ? { lastError: entry.lastError } : {}),
    }
    /* 统计与流水失败都不该影响调用本身；串行写，避免并发调用互相截断。
       这里等落盘完成再返回：技能本身已经跑了一百多毫秒，一次小文件写入是噪声，
       换来的是「调用返回时记录一定在」，设置页与排障都靠得住 */
    const call: SkillCall = { at, name, ok, ms, ...(ok || !error ? {} : { error: error.slice(0, 300) }) }
    statWrite = statWrite
      .then(() => mkdir(root, { recursive: true }).then(() => writeFile(join(root, STATS_FILE), JSON.stringify(stats), 'utf8')))
      .then(() => appendCall(root, call))
      .catch(() => {})
    await statWrite
    return justDisabled
  }

  const buildTool = (entry: SkillEntry): Tool => ({
    name: `${TOOL_PREFIX}${entry.name}`,
    description: entry.when,
    parameters: entry.params,
    /* 技能代码可能写文件，只读模式一律不给跑：那是「只读」这两个字的下限 */
    needsWrite: true,
    async run(args, ctx) {
      if (!ctx.fullAccess) {
        return {
          ok: false,
          content: [
            `技能 ${entry.name} 可能会写文件，现在是只读权限，不执行。`,
            '要跑它：在输入区把「只读」切成「完全访问」。',
          ].join('\n'),
        }
      }
      /* cwd 用工作区根：技能处理的是这个项目里的文件，相对路径要和用户说的一致 */
      const startedAt = Date.now()
      const result = await runSkillFile({
        file: join(root, entry.name, 'run.mjs'),
        cwd: ctx.workspaceDir,
        mode: 'run',
        args,
        timeoutMs: RUN_TIMEOUT,
        signal: ctx.signal,
      })
      const justDisabled = await record(entry.name, result.ok, Date.now() - startedAt, result.ok ? undefined : result.output)
      const stopNote = justDisabled
        ? `\n\n（${entry.name} 已经连续失败 ${DISABLE_AFTER} 次，自动停用了。它不会再出现在工具表和技能目录里；`
          + '要恢复：设置 → 技能 → 启用，或者让用户同意后重建它。）'
        : ''
      return {
        ok: result.ok,
        content: result.ok
          ? (result.output || '（技能没有输出）')
          : `技能 ${entry.name} 执行失败：\n${result.output || '（没有输出）'}${stopNote}`,
        summary: `${entry.name} → ${result.ok ? '完成' : '失败'}`,
      }
    },
  })

  /* 停用与归档的技能都不进工具表：连续失败三次、或者二十轮没人用的东西摆在模型面前，它一定会试 */
  const build = () => {
    toolMap = new Map(
      entries.filter((entry) => entry.status === 'active').map((entry) => [`${TOOL_PREFIX}${entry.name}`, buildTool(entry)]),
    )
  }

  const refresh = async () => {
    const scan = await scanSkills(workspaceDir)
    entries = scan.skills
    brokenList = scan.broken
    stats = await readStats(root)
    build()
  }

  await refresh()

  /**
   * 每轮运行给「没被用到」的技能记一次缺勤，到 ARCHIVE_AFTER 就归档。
   *
   * 放在建库时做（每轮一次），而不是运行结束时：结束时有多条返回路径，
   * 漏一条就少记一次；建库只有一处。被用到的技能在 record() 里把计数清零，
   * 所以「建库 +1、用一次归零」和「这一轮没用到」是等价的。
   */
  const bumpIdle = async () => {
    if (!entries.length) return
    let changed = false
    for (const entry of entries) {
      if (entry.status !== 'active') continue
      entry.idleRuns += 1
      changed = true
      if (entry.idleRuns >= ARCHIVE_AFTER) entry.status = 'archived'
      stats[entry.name] = {
        calls: entry.calls,
        failures: entry.failures,
        streak: entry.streak,
        status: entry.status,
        idleRuns: entry.idleRuns,
        lastUsedAt: entry.lastUsedAt,
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
      }
    }
    if (!changed) return
    build()
    await mkdir(root, { recursive: true })
      .then(() => writeFile(join(root, STATS_FILE), JSON.stringify(stats), 'utf8'))
      .catch(() => {})
  }

  await bumpIdle()

  let createToolCache: Tool | null = null

  const createTool = (): Tool => {
    if (createToolCache) return createToolCache
    createToolCache = {
      name: 'create_skill',
      description: [
        '把一段会反复用到的步骤固化成技能：写入 .sagent/skills/<name>/，先跑自测，通过才注册成 skill__<name>，下一步就能直接调用。',
        '只在用户明确要求、或已经同意「做成技能」时调用；一次性的事不要做成技能。',
        'run.mjs 要导出 async function run(args)（返回字符串或对象）和 async function selftest()（不抛错即通过，不依赖工作区里的文件）。',
        '扫描工作区时跳过 .sagent/ —— 那是 agent 自己的状态目录，不是用户数据，算进去会把技能自己的文件也数进来。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '小写字母开头，只用 a-z 0-9 - _，2–40 位；会成为工具名 skill__<name>' },
          when: { type: 'string', description: '什么时候该用，写成触发条件（「当用户要…时使用」），不超过 200 字' },
          params: {
            type: 'object',
            description: '入参 JSON Schema，例如 {"type":"object","properties":{"dir":{"type":"string"}},"required":["dir"]}；没有入参也要给空 properties',
          },
          code: { type: 'string', description: 'run.mjs 全文，含 run 与 selftest 两个导出' },
          overwrite: { type: 'boolean', description: '同名技能已存在时是否覆盖，默认 false' },
        },
        required: ['name', 'when', 'params', 'code'],
      },
      needsWrite: true,
      async run(args, ctx) {
        if (!ctx.fullAccess) {
          return {
            ok: false,
            content: '造技能要写文件，现在是只读权限。让用户在输入区开启「完全访问」后再做。',
          }
        }

        const name = text(args.name).trim()
        const nameError = checkName(name)
        if (nameError) return { ok: false, content: nameError }

        const when = text(args.when).replace(/\s+/g, ' ').trim()
        if (when.length < 4) return { ok: false, content: 'when 要写清「什么时候该用」，例如「当用户要把一批文件按日期重命名时使用」' }
        if (when.length > MAX_WHEN) return { ok: false, content: `when 太长（${when.length} 字），上限 ${MAX_WHEN}` }

        const params = normalizeParams(args.params)
        if (!params.ok) return { ok: false, content: params.error }

        const code = text(args.code)
        if (!code.trim()) return { ok: false, content: 'code 是空的：要给出 run.mjs 全文' }
        if (code.length > MAX_CODE) return { ok: false, content: `code 太长（${code.length} 字符），上限 ${MAX_CODE}` }

        const target = join(root, name)
        const exists = await stat(target).then((info) => info.isDirectory()).catch(() => false)
        if (exists && args.overwrite !== true) {
          return {
            ok: false,
            content: `已经有同名技能 ${name}。要改它就在参数里带 overwrite: true（会整体替换），或者换个名字。`,
          }
        }

        /* 先写到暂存目录跑自测，通过后再改名入库：
           失败时工作区里不会留下半成品，也就不会被下一轮扫到。 */
        const stage = join(root, `.tmp-${name}-${Date.now().toString(36)}`)
        try {
          await mkdir(stage, { recursive: true })
          await writeFile(join(stage, 'SKILL.md'), renderSkill({ name, when, params: params.params }), 'utf8')
          await writeFile(join(stage, 'run.mjs'), code, 'utf8')

          const check = await runSkillFile({
            file: join(stage, 'run.mjs'),
            cwd: stage,
            mode: 'selftest',
            timeoutMs: SELFTEST_TIMEOUT,
            signal: ctx.signal,
          })

          if (!check.ok) {
            await rm(stage, { recursive: true, force: true }).catch(() => {})
            return {
              ok: false,
              content: [
                '自测没通过，技能没有入库（工作区里也不会留下半成品）。',
                `自测输出：\n${(check.output || '（没有输出）').slice(0, 2000)}`,
                '修好 selftest() 再来一次。坏技能一旦入库会被反复调用，所以这道门不放行。',
              ].join('\n'),
            }
          }

          if (exists) await rm(target, { recursive: true, force: true })
          await rename(stage, target)
        } catch (error) {
          await rm(stage, { recursive: true, force: true }).catch(() => {})
          return { ok: false, content: `写技能失败：${error instanceof Error ? error.message : String(error)}` }
        }

        await refresh()
        return {
          ok: true,
          content: [
            `技能已入库：skill__${name}`,
            `触发条件：${when}`,
            '下一步就能直接调用它，参数按 SKILL.md 里声明的传。',
          ].join('\n'),
          summary: `技能 ${name} 入库`,
        }
      },
    }
    return createToolCache
  }

  /**
   * 系统提示里的技能目录。
   *
   * 排序用调用次数而不是创建时间：常用的排前面，目录被预算截断时先保住它们。
   * 预算按字符算 —— 技能一多，目录本身就会挤掉工作区地图和记忆。
   * 第一条无论如何都给：目录里一个技能都不列，等于告诉模型「没有技能」。
   */
  const catalog = (charBudget = CATALOG_CHARS): string => {
    /* 停用与归档的都不进目录：它们已经进不了工具表，列出来只会让模型去调一个不存在的工具 */
    const usable = entries.filter((entry) => entry.status === 'active')
    const disabled = entries.filter((entry) => entry.status === 'disabled').length
    const archived = entries.filter((entry) => entry.status === 'archived').length
    if (!usable.length) {
      if (!disabled && !archived) return ''
      const why = [disabled ? `${disabled} 个连续失败被停用` : '', archived ? `${archived} 个长期没用已归档` : ''].filter(Boolean).join('、')
      return [
        '## 技能',
        '',
        `- 现有技能都不可用：${why}（设置 → 技能 里可以恢复或删除）。`,
        '- 这一轮先按普通做法做；如果同类步骤反复出现，可以重新做一个。',
      ].join('\n')
    }
    const ranked = [...usable].sort(
      (left, right) => right.calls - left.calls || right.lastUsedAt - left.lastUsedAt || left.name.localeCompare(right.name),
    )

    const header = '## 已经造好的技能（同类任务直接调，不要重写）'
    const tail = `调用就是普通工具调用；失败时先 read_file ${SKILLS_DIR}/<名字>/SKILL.md 看它怎么写的，再决定修它还是换做法。`
    const lines = [header, '']
    /* 先扣掉固定开销，剩下的才是条目预算 */
    let used = header.length + tail.length + 2
    let shown = 0

    for (const entry of ranked) {
      if (shown >= CATALOG_ITEMS) break
      const line = `- \`${TOOL_PREFIX}${entry.name}\` — ${entry.when}${entry.calls ? `（用过 ${entry.calls} 次）` : ''}`
      if (shown > 0 && used + line.length > charBudget) break
      lines.push(line)
      used += line.length + 1
      shown += 1
    }
    if (ranked.length > shown) lines.push(`- 还有 ${ranked.length - shown} 个没列出（list_dir ${SKILLS_DIR} 可以看全）`)
    if (disabled) lines.push(`- 另有 ${disabled} 个技能连续失败被停用（设置 → 技能 里可以恢复）`)
    if (archived) lines.push(`- 另有 ${archived} 个技能长期没用到，已归档（设置 → 技能 里可以恢复）`)
    if (brokenList.length) {
      lines.push(`- 有 ${brokenList.length} 个技能读不出来（${brokenList.slice(0, 3).map((item) => item.dir).join('、')}），要修或删`)
    }
    lines.push('', tail)
    return lines.join('\n')
  }

  return {
    list: () => entries,
    broken: () => brokenList,
    tools: () => [...toolMap.values()],
    createTool,
    catalog,
    refresh,
  }
}
