import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { openSecure, readAll } from '../egress.ts'
import { globToRegExp, PathDenied, realPathInRoot, relPath, resolveInRoot, walk } from './paths.ts'
import { captionOf, fetchAndSaveImage, pruneImages } from '../images.ts'
import { describeImage, verifyImage } from '../imageVerify.ts'
import { appendAudit, assessCommand, killTree, sandboxEnv } from '../sandbox.ts'
import { recordChange } from '../changes.ts'
import type { SessionProposal } from '../../shared/contracts.ts'
import { expandQueries, queryHasModel, searchImages, searchImagesAll, titleMatchesQuery } from '../imageSearch.ts'
import type { ImageHit } from '../imageSearch.ts'
import { systemTools } from './system.ts'

/**
 * 内置工具集：对齐 Claude Code 的最小集（Read / Write / Edit / Bash / Glob / Grep）
 * 加一个 WebFetch。
 *
 * 为什么内置而不是全走 MCP：MCP 服务器要 npx 拉包、起子进程，冷启动慢；
 * 文件与命令这几样是每次对话都要用的，内置更快也更可控。
 * 生态工具（git / memory / 各种 SaaS）走 MCP，见 mcp.ts。
 */

export type ToolResult = { ok: boolean; content: string; summary?: string }

export type ToolContext = {
  workspaceDir: string
  /** 工作区是否被授予写入与执行权限（对应界面的「完全访问」） */
  fullAccess: boolean
  signal: AbortSignal
  /**
   * 让工具能主动发事件。目前只有「提议开会/开工」用得上。
   * 工作流节点里不给 —— 节点不该自己去改用户的模式。
   */
  emit?: (event: { type: 'session.proposed'; taskId: string; proposal: SessionProposal }) => void
  /** 当前 run 的 taskId，发事件时要带 */
  taskId?: string
  /**
   * 取图工具把「已落盘、可直接显示」的 markdown 行交出来。
   *
   * 为的是最后一道保险：模型看完工具结果却一个都没贴（或者贴了自己编的），
   * 收尾时由服务端把这些行补进回复 —— 用户至少能看到图，
   * 而不是读一段「这次真的取到了」然后什么都没有。
   */
  onImages?: (lines: string[]) => void
  /**
   * 危险命令的确认闸门。没有通道（工作流节点、离线任务）时按拒绝处理 ——
   * 拿不到用户确认，就不该执行不可逆操作。
   */
  requestApproval?: (input: { command: string; level: string; reason: string }) => Promise<boolean>
}

export type Tool = {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** 需要写入或执行权限的工具，未授权时直接拒绝并给出可操作提示 */
  needsWrite?: boolean
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>
}

const str = (value: unknown, fallback = '') => (typeof value === 'string' ? value : fallback)
const num = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)

const MAX_READ = 200 * 1024
const MAX_LINES = 2000


/**
 * 执行一条 shell 命令，返回退出码与输出。
 *
 * run_command 与 run_script 共用一份：Windows 上的引号处理很微妙
 * （`spawn('cmd', ['/c', command])` 会多包一层引号、把内部双引号转义成 `\"`，
 * cmd 不认，命令里带引号时会静默丢参数），这种地方只该有一份实现。
 */
async function execShell(
  command: string,
  options: { cwd: string; timeoutMs: number; signal: AbortSignal },
): Promise<{ code: number | null; output: string; failedToStart?: string }> {
  const isWindows = process.platform === 'win32'
  /* 工作区目录可能还不存在（新建工作区后第一件事就是跑命令）。
     spawn 的 cwd 不存在时只会给一句 "spawn cmd ENOENT"，
     模型与用户都读不出「其实是目录没建」，所以先建好。 */
  await mkdir(options.cwd, { recursive: true }).catch(() => {})

  return await new Promise((resolvePromise) => {
    const shellArgs = isWindows ? ['/d', '/s', '/c', `"${command}"`] : ['-lc', command]
    const child = spawn(isWindows ? (process.env.comspec || 'cmd.exe') : 'bash', shellArgs, {
      cwd: options.cwd,
      windowsHide: true,
      /* 不继承全量环境：那里面有模型密钥，一条 env 就抄走了 */
      env: sandboxEnv(),
      /* POSIX 上开新进程组，超时才能按组杀干净 */
      detached: !isWindows,
      windowsVerbatimArguments: isWindows,
    })

    let output = ''
    const push = (chunk: Buffer) => {
      if (output.length < 20_000) output += chunk.toString('utf8')
    }
    child.stdout.on('data', push)
    child.stderr.on('data', push)

    /* 杀进程树：只杀 shell 的话，它起的子进程会变孤儿继续跑 */
    const timer = setTimeout(() => { killTree(child.pid); child.kill('SIGKILL') }, options.timeoutMs)
    const onAbort = () => { killTree(child.pid); child.kill('SIGKILL') }
    options.signal.addEventListener('abort', onAbort, { once: true })

    child.on('error', (error) => {
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      const reason = (error as NodeJS.ErrnoException).code === 'ENOENT'
        ? `无法启动 shell（${isWindows ? 'cmd' : 'bash'}）或工作目录不存在：${options.cwd}`
        : error.message
      resolvePromise({ code: null, output: '', failedToStart: reason })
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      options.signal.removeEventListener('abort', onAbort)
      resolvePromise({ code, output })
    })
  })
}

/* 拒绝也要说人话：说清为什么不做 + 给可执行的替代，而不是只抛一句「无权限」 */
function denied(): ToolResult {
  return {
    ok: false,
    content: [
      '我现在是只读权限，不会直接改这个工作区。',
      '两个办法：',
      '1. 在输入区右下角把「只读」切换成「完全访问」，我再动手；',
      '2. 我把完整的文件内容或改动写给你，你自己保存。',
    ].join('\n'),
  }
}

async function guard<T>(fn: () => Promise<T>): Promise<T | ToolResult> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof PathDenied) {
      return {
        ok: false,
        content: [
          error.message,
          '我只会碰当前工作区里的文件，工作区之外的路径不动。',
          '要处理外部文件：在左侧切一个指向那里的工作区，或先把文件复制进来。',
        ].join('\n'),
      }
    }
    return { ok: false, content: error instanceof Error ? error.message : String(error) }
  }
}

export const builtinTools: Tool[] = [
  {
    name: 'list_dir',
    description: '列出目录下的文件与子目录（相对工作区路径）。不传 path 则列工作区根目录。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: '相对路径，默认 .' } },
    },
    async run(args, ctx) {
      return guard(async () => {
        const target = await realPathInRoot(ctx.workspaceDir, str(args.path, '.'))
        const info = await stat(target).catch(() => null)
        if (!info) {
          return {
            ok: false,
            content: `这个目录还不存在：${str(args.path, '.')}。工作区可能是新建的、还没放东西；要创建它请用 make_dir。`,
          }
        }
        if (!info.isDirectory()) return { ok: false, content: `不是目录：${str(args.path, '.')}` }

        const { readdir } = await import('node:fs/promises')
        const items = await readdir(target, { withFileTypes: true })
        const lines = items
          .filter((item) => !item.name.startsWith('.') || item.name === '.env.example')
          .sort((left, right) => Number(right.isDirectory()) - Number(left.isDirectory()) || left.name.localeCompare(right.name))
          .slice(0, 200)
          .map((item) => `${item.isDirectory() ? 'd' : '-'} ${item.name}`)

        return { ok: true, content: `${relPath(ctx.workspaceDir, target)}\n${lines.join('\n') || '(空)'}` }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'read_file',
    description: '读取文本文件，返回带行号的内容。大文件可用 offset/limit 分段读。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对工作区路径' },
        offset: { type: 'number', description: '从第几行开始（1 起）' },
        limit: { type: 'number', description: '最多读多少行，默认 400' },
      },
      required: ['path'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const target = await realPathInRoot(ctx.workspaceDir, str(args.path))
        const info = await stat(target)
        if (info.size > MAX_READ) return { ok: false, content: `文件过大（${info.size} 字节），请用 offset/limit 或 grep 定位` }

        const text = await readFile(target, 'utf8')
        const all = text.split('\n')
        const offset = Math.max(1, num(args.offset, 1))
        /**
         * 默认一次读 800 行（约 3 万 token）。
         *
         * 原来是 400 行：实测读一份 36KB 的 ROADMAP 要来回四次，每次都是
         * 全量上下文重发 —— 一个「总结这份文档」的请求烧掉 11 万 token，
         * 而文件本身只有一万多 token。少一次往返就省一大截。
         */
        const limit = Math.min(MAX_LINES, Math.max(1, num(args.limit, 800)))
        const slice = all.slice(offset - 1, offset - 1 + limit)
        const body = slice.map((line, index) => `${offset + index}| ${line}`).join('\n')
        /* 总行数写在**开头**：写在末尾时模型经常读不到就急着往下做事 */
        const head = all.length > limit
          ? `（共 ${all.length} 行，这次给到第 ${Math.min(all.length, offset - 1 + limit)} 行；要看后面用 offset=${offset + limit}）\n`
          : ''
        const tail = ''

        return { ok: true, content: head + body + tail }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'glob',
    description: '按文件名模式查找文件，支持 * ** ?。返回相对路径，按修改时间倒序。',
    parameters: {
      type: 'object',
      properties: { pattern: { type: 'string', description: '例如 src/**/*.ts' } },
      required: ['pattern'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const pattern = str(args.pattern, '**/*')
        const matcher = globToRegExp(pattern)
        const files = await walk(ctx.workspaceDir)
        const hits = files.filter((file) => matcher.test(file.rel)).sort((left, right) => right.mtime - left.mtime).slice(0, 100)
        return {
          ok: true,
          content: hits.length ? hits.map((file) => file.rel).join('\n') : `没有匹配 ${pattern} 的文件`,
        }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'grep',
    description: '在工作区文件内容里按正则搜索，返回「文件:行号: 内容」。默认最多 60 条。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: '正则表达式' },
        glob: { type: 'string', description: '限定文件范围，例如 src/**/*.ts' },
        max: { type: 'number', description: '最多返回多少条，默认 60' },
      },
      required: ['pattern'],
    },
    async run(args, ctx) {
      return guard(async () => {
        let regex: RegExp
        try {
          regex = new RegExp(str(args.pattern), 'i')
        } catch {
          return { ok: false, content: `正则不合法：${str(args.pattern)}` }
        }
        const limit = Math.min(200, Math.max(1, num(args.max, 60)))
        const matcher = args.glob ? globToRegExp(str(args.glob)) : null
        const files = await walk(ctx.workspaceDir)
        const hits: string[] = []

        for (const file of files) {
          if (matcher && !matcher.test(file.rel)) continue
          if (file.size > MAX_READ) continue
          let text: string
          try {
            text = await readFile(file.path, 'utf8')
          } catch {
            continue
          }
          if (!text.includes('\n') && text.length > 100_000) continue
          const lines = text.split('\n')
          for (let i = 0; i < lines.length; i++) {
            if (!regex.test(lines[i])) continue
            hits.push(`${file.rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`)
            if (hits.length >= limit) break
          }
          if (hits.length >= limit) break
        }

        return { ok: true, content: hits.length ? hits.join('\n') : `没有匹配 /${str(args.pattern)}/ 的内容` }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'write_file',
    description: '写入或覆盖文件（需要完全访问权限）。**第一次写文件前先过一遍系统提示开头的「动手之前」**：这一轮如果要建/改 3 个以上文件、或分 3 个以上阶段，先调 propose_session 提议工作流，不要直接开工。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
    needsWrite: true,
    async run(args, ctx) {
      if (!ctx.fullAccess) return denied()
      return guard(async () => {
        const target = await realPathInRoot(ctx.workspaceDir, str(args.path))
        const content = str(args.content)

        /* 先留底：能确定原内容才记台账。存在但读不出来的（二进制/权限）
           一律不记 —— 撤销时把「读不到」当「原本不存在」会误删文件。 */
        const exists = await stat(target).then(() => true).catch(() => false)
        const before = exists ? await readFile(target, 'utf8').catch(() => undefined) : null

        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, content, 'utf8')

        if (ctx.taskId && before !== undefined) {
          void recordChange({ runId: ctx.taskId, rel: relPath(ctx.workspaceDir, target), before, after: content })
        }
        return { ok: true, content: `已写入 ${relPath(ctx.workspaceDir, target)}（${content.length} 字符）` }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'edit_file',
    description: '精确替换文件中的一段文本（需要完全访问权限）。find 必须唯一命中。多阶段任务先按系统提示开头的「动手之前」判断该不该走工作流。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        find: { type: 'string', description: '要替换的原文，必须唯一' },
        replace: { type: 'string', description: '替换成什么' },
      },
      required: ['path', 'find', 'replace'],
    },
    needsWrite: true,
    async run(args, ctx) {
      if (!ctx.fullAccess) return denied()
      return guard(async () => {
        const target = await realPathInRoot(ctx.workspaceDir, str(args.path))
        const text = await readFile(target, 'utf8')
        const find = str(args.find)
        if (!find) return { ok: false, content: 'find 不能为空' }

        const first = text.indexOf(find)
        if (first < 0) return { ok: false, content: '没有找到要替换的原文，请先用 read_file 确认' }
        if (text.indexOf(find, first + 1) >= 0) return { ok: false, content: 'find 命中多处，请提供更长的上下文' }

        const after = text.slice(0, first) + str(args.replace) + text.slice(first + find.length)
        await writeFile(target, after, 'utf8')
        if (ctx.taskId) {
          void recordChange({ runId: ctx.taskId, rel: relPath(ctx.workspaceDir, target), before: text, after })
        }
        return { ok: true, content: `已修改 ${relPath(ctx.workspaceDir, target)}` }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'make_dir',
    description: '创建目录（需要完全访问权限），父目录不存在会一起创建。',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
    needsWrite: true,
    async run(args, ctx) {
      if (!ctx.fullAccess) return denied()
      return guard(async () => {
        const target = await realPathInRoot(ctx.workspaceDir, str(args.path))
        await mkdir(target, { recursive: true })
        return { ok: true, content: `已创建 ${relPath(ctx.workspaceDir, target)}` }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'run_command',
    description: process.platform === 'win32'
      ? '在工作区里执行命令，Windows 走 cmd.exe（需要完全访问权限）。用 dir / type / findstr，不要用 ls / head / grep / $?。返回 stdout/stderr，最多 20KB。'
      : '在工作区里执行 shell 命令（bash，需要完全访问权限）。返回 stdout/stderr，最多 20KB。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeoutMs: { type: 'number', description: '默认 30000' },
      },
      required: ['command'],
    },
    needsWrite: true,
    async run(args, ctx) {
      if (!ctx.fullAccess) return denied()
      return guard(async () => {
        const command = str(args.command)
        const timeoutMs = Math.min(120_000, Math.max(1000, num(args.timeoutMs, 30_000)))
        const isWindows = process.platform === 'win32'
        const cwd = resolve(ctx.workspaceDir)

        /* 执行前先看一眼：会毁系统或整个仓库的命令不进去 */
        const risk = assessCommand(command)
        if (risk.level === 'danger') {
          /* 先问人，再决定跑不跑。问不到人 = 拒绝。 */
          const allowed = ctx.requestApproval
            ? await ctx.requestApproval({
              command,
              level: risk.level,
              reason: risk.hits.join('、') || '这条命令可能造成不可逆的破坏',
            })
            : false

          void appendAudit({
            at: Date.now(),
            command,
            level: risk.level,
            hits: risk.hits,
            blocked: !allowed,
          })

          if (!allowed) {
            return {
              ok: false,
              content: [
                `这条命令没有执行：${risk.hits.join('、') || '风险过高'}。`,
                risk.advice ? `更好的做法：${risk.advice}。` : '',
                '它属于不可逆操作，需要用户点「允许」；没有人确认时一律不跑。',
                '如果你的目标其实可以用工作区内的具体路径完成，换一种写法再试。',
              ].filter(Boolean).join('\n'),
            }
          }
        }

        const { code, output, failedToStart } = await execShell(command, {
          cwd,
          timeoutMs,
          signal: ctx.signal,
        })
        if (failedToStart) return { ok: false, content: `无法执行：${failedToStart}` }

        void appendAudit({ at: Date.now(), command, level: risk.level, hits: risk.hits, exit: code })
        const trimmed = output.length > 20_000 ? `${output.slice(0, 20_000)}\n…（已截断）` : output
        /* 有副作用的命令要留一句提醒，模型和用户都该知道刚才动了什么 */
        const note = risk.level === 'caution' ? `\n（有副作用：${risk.hits.join('、')}）` : ''
        /* 模型最容易犯的错：在 cmd 里写 bash 语法。它看到「不是内部或外部命令」
           往往会换一条同样错的写法，直接把正确写法告诉它 */
        const posixHint = isWindows
          && /不是内部或外部命令|is not recognized as an internal/i.test(trimmed)
          && /(^|[\s;&|])(ls|head|tail|cat|grep|sed|awk|which|export|test)\b/.test(command)
          ? '\n提示：当前是 Windows cmd.exe，不是 bash —— 用 dir / type / findstr，不要用 ls / head / grep / $?。'
          : ''

        return {
          ok: code === 0,
          content: `exit ${code}${note}${posixHint}\n${trimmed || '(无输出)'}`,
          summary: `${basename(command.split(' ')[0])} → exit ${code}`,
        }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'run_script',
    description: [
      '把一段脚本写进临时目录并执行，一步完成 —— 不用先 write_file 再 run_command，',
      '也不会在工作区留下 .ps1/.sh 垃圾。脚本内容直接传，避开命令行引号地狱。',
      process.platform === 'win32'
        ? 'language 选 powershell（推荐，能处理中文和复杂引号）或 cmd（.bat）。'
        : 'language 选 bash，或者 node 跑 Node 脚本。',
      '适合：探测页面结构、批量处理、跑一段一次性逻辑。返回 stdout/stderr，最多 20KB。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        language: { type: 'string', enum: ['powershell', 'cmd', 'node', 'bash'], description: '默认 powershell（Windows）/ bash（其他）' },
        code: { type: 'string', description: '完整脚本内容' },
        timeoutMs: { type: 'number', description: '默认 60000，最多 180000' },
      },
      required: ['code'],
    },
    needsWrite: true,
    async run(args, ctx) {
      if (!ctx.fullAccess) return denied()
      return guard(async () => {
        const language = str(args.language, process.platform === 'win32' ? 'powershell' : 'bash')
        const script = str(args.code)
        if (!script.trim()) return { ok: false, content: 'code 是空的' }

        const timeoutMs = Math.min(180_000, Math.max(1000, num(args.timeoutMs, 60_000)))
        const ext = ({ powershell: 'ps1', cmd: 'bat', node: 'mjs', bash: 'sh' } as Record<string, string>)[language] ?? 'txt'
        const dir = join(resolve(ctx.workspaceDir), '.sagent', 'tmp')
        await mkdir(dir, { recursive: true })
        /* 随机后缀：同一毫秒里连开两个也不会互相覆盖 */
        const file = join(dir, `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}.${ext}`)
        await writeFile(file, script, 'utf8')

        const command = language === 'powershell'
          ? `powershell -NoProfile -ExecutionPolicy Bypass -File "${file}"`
          : language === 'node'
            ? `node "${file}"`
            : language === 'bash'
              ? `bash "${file}"`
              : `call "${file}"`

        /* 危险内容和 run_command 同一套闸门：脚本里写 rm -rf / 照样要问人 */
        const risk = assessCommand(script)
        if (risk.level === 'danger') {
          const allowed = ctx.requestApproval
            ? await ctx.requestApproval({
              command: script.slice(0, 2000),
              level: risk.level,
              reason: risk.hits.join('、') || '这段脚本可能造成不可逆的破坏',
            })
            : false
          void appendAudit({ at: Date.now(), command: `run_script:${language}`, level: risk.level, hits: risk.hits, blocked: !allowed })
          if (!allowed) {
            return {
              ok: false,
              content: [
                `这段脚本没有执行：${risk.hits.join('、') || '风险过高'}。`,
                '它属于不可逆操作，需要用户点「允许」；没有人确认时一律不跑。',
              ].join('\n'),
            }
          }
        }

        const started = Date.now()
        const { code, output, failedToStart } = await execShell(command, {
          cwd: resolve(ctx.workspaceDir),
          timeoutMs,
          signal: ctx.signal,
        })
        /* 跑完就删：脚本内容在 trace 里已经有一份，留着只会变成垃圾 */
        await unlink(file).catch(() => {})

        if (failedToStart) return { ok: false, content: `无法执行：${failedToStart}` }

        void appendAudit({ at: Date.now(), command: `run_script:${language}`, level: risk.level, hits: risk.hits, exit: code })
        const trimmed = output.length > 20_000 ? `${output.slice(0, 20_000)}\n…（已截断）` : output
        return {
          ok: code === 0,
          content: `exit ${code}（${language}，${Math.round((Date.now() - started) / 1000)}s）\n${trimmed || '(无输出)'}`,
          summary: `run_script ${language} → exit ${code}`,
        }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'search_images',
    description: '只检索不下载，返回标题、尺寸、来源与可下载地址。一般不用它——要看图直接用 fetch_images；只有在需要挑选特定某一张时才先检索。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词，尽量带上型号与场景，例如「索尼 A7R2 实拍 样张」' },
        limit: { type: 'number', description: '要几条，默认 6，最多 12' },
      },
      required: ['query'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const query = str(args.query)
        const limit = Math.min(12, Math.max(1, num(args.limit, 6)))
        const hits = await searchImages(query, limit, ctx.signal)
        if (!hits.length) {
          return { ok: false, content: `没有搜到「${query}」的图片。换个更具体的词（型号 + 场景），或改用 web_fetch 抓指定页面的图集。` }
        }
        const lines: string[] = [`「${query}」找到 ${hits.length} 张：`]
        hits.forEach((hit, index) => {
          lines.push(`${index + 1}. ${hit.title}${hit.width && hit.height ? ` — ${hit.width}×${hit.height}` : ''}${hit.site ? ` · ${hit.site}` : ''}`)
          if (hit.original) lines.push(`   原图：${hit.original}`)
          if (hit.thumb) lines.push(`   缩略图：${hit.thumb}`)
          if (hit.page) lines.push(`   出处：${hit.page}`)
        })
        lines.push(
          '',
          '挑 2–4 张用 fetch_image 下载；下载后把返回的 markdown 行原样放进回复，界面才会显示图片。',
          '挑图标准：优先「样片 / 实拍 / 人像 / 风光」这类成片，尺寸大的原图优先；',
          '避开菜单截图、参数表、器材开箱图、带大片水印的图 —— 那不是用户要看的样片。',
        )
        return { ok: true, content: lines.join('\n'), summary: `${hits.length} 张` }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'fetch_images',
    description: '找图/照片第一步就用它：给一个关键词，自动检索、下载并**用视觉模型核对画面**（是不是同一对象、产品图还是实拍），跳过不相关的，返回能直接显示的 markdown 行。图注里带真实画面描述。只读权限也能用。不要先去抓图集页找地址——那是十倍的时间。要精确指定某一张时才用 search_images + fetch_image。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词，尽量具体，例如「索尼 A7R2 实拍样张」「兰亭集序 神龙本」' },
        count: { type: 'number', description: '要几张，默认 3，最多 4' },
      },
      required: ['query'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const query = str(args.query)
        if (!query.trim()) return { ok: false, content: '搜索词不能为空' }
        const want = Math.min(4, Math.max(1, num(args.count, 3)))
        /* 查询改写：中文品牌换英文，再补一路意图词。多路并发，合并去重 */
        const variants = expandQueries(query)
        const batches = await Promise.all(variants.map((variant) => searchImagesAll(variant, 12, ctx.signal).catch(() => [])))
        const merged: ImageHit[] = []
        const seenUrl = new Set<string>()
        for (const batch of batches) {
          for (const hit of batch) {
            const key = (hit.original ?? hit.thumb ?? '').split('?')[0].toLowerCase()
            if (!key || seenUrl.has(key)) continue
            seenUrl.add(key)
            merged.push(hit)
          }
        }
        const hits = merged.slice(0, 24)
        if (!hits.length) {
          return { ok: false, content: `没有搜到「${query}」的图片。换个更具体的词（人物 + 作品 / 型号 + 场景），或改用 web_fetch 抓图集页。` }
        }

        const failures: string[] = []
        const picked: { saved: Awaited<ReturnType<typeof fetchAndSaveImage>>; hit: typeof hits[number]; verdict: Awaited<ReturnType<typeof verifyImage>> }[] = []

        /* 先用标题筛：型号对不上的（腾龙洞 vs 腾龙 28-200）根本不进候选池。
           带型号的查询不做兜底 —— 没有匹配就是没搜到，宁可让模型换词，
           也不要把别的镜头/无关风景拿来凑数。 */
        const titled = hits.filter((hit) => titleMatchesQuery(hit.title, query))
        const pool = titled.length ? titled : (queryHasModel(query) ? [] : hits)
        if (!pool.length) {
          return {
            ok: false,
            content: [
              `搜「${query}」返回的 ${hits.length} 条标题里，没有一条对得上这个型号——`,
              '它们是别的镜头或无关页面，下载下来只会是错图。',
              '',
              '换一次再搜：型号写全（含品牌英文名，如 Tamron 28-200mm F2.8-5.6 Di III RXD sample），',
              '或改成查产品外观（去掉「样片」，加「外观 / 镜头」）。不要用这批图凑数。',
            ].join('\n'),
          }
        }

        /* 串行下载：并发容易被图床当成爬虫。失败（403 / 证书 / 占位图）返回很快，不会拖住整轮 */
        for (const hit of pool.slice(0, 9)) {
          if (picked.length >= Math.max(want * 2, want + 2)) break
          if (failures.length >= want * 3) break

          /* 原图挂了要退到缩略图：很多站对 original 防盗链、对 thumb 放行。
             以前只试一个地址，等于把这些本来能拿的图直接判死。 */
          const candidates = [hit.original, hit.thumb].filter((url): url is string => Boolean(url))
          if (!candidates.length) continue

          let saved: Awaited<ReturnType<typeof fetchAndSaveImage>> | null = null
          let lastError: unknown = null
          for (const url of candidates) {
            try {
              saved = await fetchAndSaveImage(url, undefined, ctx.signal)
              break
            } catch (error) {
              lastError = error
            }
          }

          if (!saved) {
            failures.push(`${hit.title.slice(0, 24)} — ${lastError instanceof Error ? lastError.message : '下载失败'}`)
            continue
          }
          picked.push({ saved, hit, verdict: null })
        }

        /* 看图核对：最多 6 张、3 并发。核不出来就返回 null，退回「未核对」，绝不假装核过 */
        const verifyList = picked.slice(0, 6)
        let cursor = 0
        await Promise.all(Array.from({ length: Math.min(3, verifyList.length) }, async () => {
          while (cursor < verifyList.length) {
            const index = cursor
            cursor += 1
            const item = verifyList[index]
            item.verdict = await verifyImage(item.saved, query, ctx.signal).catch(() => null)
          }
        }))

        const verified = picked.filter((item) => item.verdict)
        const order: Record<string, number> = { sample: 0, product: 1, unrelated: 2 }
        const chosen = verified.length
          ? verified
            .filter((item) => item.verdict?.match)
            .sort((left, right) => (order[left.verdict!.kind] ?? 2) - (order[right.verdict!.kind] ?? 2))
            .slice(0, want)
          /* 核对不可用（没配视觉模型 / 网络失败）：退回原来的顺序，并在图注里标明未核对 */
          : picked.slice(0, want)

        if (!chosen.length) {
          const seen = picked
            .filter((item) => item.verdict && !item.verdict.match)
            .map((item) => `- ${item.hit.title.slice(0, 24)}：${item.verdict!.caption}`)
          return {
            ok: false,
            content: [
              `「${query}」搜到 ${hits.length} 条，下载了 ${picked.length} 张，但**核对后没有一张是你要找的东西**：`,
              ...seen.slice(0, 5),
              '',
              '不要退而求其次贴这些图（用户一眼就能看出不对）。换更具体的词再搜一次：',
              '型号写全（腾龙 28-200mm F2.8-5.6 Di III RXD）、场景写清（实拍样片 / 产品外观 / 官方图）。',
            ].join('\n'),
          }
        }

        const lines: string[] = chosen.map(({ saved, hit, verdict }) => {
          const caption = captionOf(saved)
          /* alt 里不能出现 ] 和换行，否则 markdown 会截断；标题里的括号套娃也去掉 */
          const title = hit.title
            .replace(/[（(\[【][^）)\]】]*[）)\]】]/g, '')
            .replace(/[[\]\r\n]/g, ' ')
            .trim()
            .slice(0, 30) || '图片'
          const head = `${title}${saved.source ? `（来源：${saved.source}）` : ''}${caption ? ` · ${caption}` : ''}`
          const look = verdict
            ? `｜${verdict.kind === 'product' ? '产品图' : '画面'}：${verdict.caption}`
            : '｜未核对画面'
          return `![${head}${look}](/api/file/${saved.id})`
        })

        if (!lines.length) {
          return {
            ok: false,
            content: [
              `「${query}」搜到 ${hits.length} 条，但一张都没下载成功：`,
              ...failures.slice(0, 6).map((item) => `- ${item}`),
              '换一组关键词再试一次；不要给用户编图片地址。',
            ].join('\n'),
          }
        }

        const tail = failures.length
          ? `\n另有 ${failures.length} 张候选不可用（不要贴）：\n${failures.slice(0, 5).map((item) => `- ${item}`).join('\n')}`
          : ''
        const checked = verified.length
          ? `已核对画面 ${verified.length} 张，其中 ${chosen.length} 张相关（${chosen.map((item) => item.verdict!.kind).join('、')}）。`
          : '没有可用的视觉模型，这批图**没有核对画面**，图注里已标明。'

        /* 在返回之前把这些行交出去：模型一个都没贴时，收尾要拿它兜底 */
        if (lines.length && ctx.onImages) ctx.onImages(lines)

        return {
          ok: true,
          content: [
            `检索「${query}」命中 ${hits.length} 条，下载 ${picked.length} 张，交付 ${lines.length} 张。`,
            checked,
            '',
            ...lines,
            tail,
            '',
            '**这些图注里的「画面」是视觉模型真的看过的结果**，原样贴出去，不要再自己描述画面，',
            '也不要补「未经核对」—— 核对过了。只有写着「未核对画面」的才需要向用户说明没核对。',
            '禁止自己改写这些地址或另编 /api/file/<id>，编出来的地址在界面里是破图。',
            '也不要用 [图] 这类占位符代替地址 —— 那等于没给。',
          ].join('\n'),
          summary: `${lines.length} 张可用（${verified.length ? '已核对' : '未核对'}）`,
        }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'look_at_image',
    description: '用视觉模型看一张用户贴过的图，返回画面描述。只在上下文里说「图片没能解析」时用；正常贴图已经在上下文里带了描述。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '图片 id（上下文里给出的那串）' },
      },
      required: ['id'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const id = str(args.id).trim()
        if (!/^[a-f0-9]{8,}$/i.test(id)) return { ok: false, content: 'id 看起来不对：应该是 /api/uploads 返回的那串十六进制。' }
        const text = await describeImage(id, ctx.signal, true)
        if (!text) {
          return { ok: false, content: '这张图还是解析不出来（视觉模型不可用或图片不存在）。请用户重发，或让他用文字描述画面。' }
        }
        return { ok: true, content: `画面描述：\n${text}`, summary: '已看图' }
      }) as Promise<ToolResult>
    },
  },
  {
    name: 'fetch_image',
    description: '下载一张图片到本地并给出可在界面显示的地址（jpeg/png/webp/gif，单张 ≤8MB）。回复里要原样贴返回的 markdown 行。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '图片地址（https；http 会自动尝试升级）' },
        alt: { type: 'string', description: '图片说明，会作为图注显示，建议带上来源或拍摄参数' },
      },
      required: ['url'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const url = str(args.url)
        const alt = str(args.alt, '图片')
        const saved = await fetchAndSaveImage(url, undefined, ctx.signal)
        void pruneImages()
        const caption = captionOf(saved)
        const markdown = `![${alt}](/api/file/${saved.id})`
        return {
          ok: true,
          content: [
            `已保存：${saved.mime} · ${Math.round(saved.bytes / 1024)}KB${caption ? ` · ${caption}` : ''}${saved.source ? ` · 来源 ${saved.source}` : ''}`,
            '把这行原样放进回复（界面会渲染成图片，外链不会直连，不会泄露你的 IP）：',
            markdown,
            caption ? `图注建议：${caption}` : '',
          ].filter(Boolean).join('\n'),
          summary: `${saved.mime} ${Math.round(saved.bytes / 1024)}KB`,
        }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'propose_session',
    description: '该开会议（要多种角色互相拆台）或该跑工作流（能拆成多步、每步都要落地）时，用它向用户提议。**只是提议，不会真的开始** —— 用户点确认后才执行。任务有 3 个以上阶段、要建/改 3 个以上文件、或要在几个方案里选一个时，先提议再动手；提议之后先用一两句话给你的判断，别干等。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['meeting', 'workflow'], description: 'meeting = 多角色讨论；workflow = 多步执行' },
        reason: { type: 'string', description: '一句话：为什么这件事需要开会/跑流程，而不是直接答' },
        topic: { type: 'string', description: '会议议题或工作流目标，写成一句可执行的话' },
        roleIds: { type: 'array', items: { type: 'string' }, description: '建议参与的角色 id，从花名册里选' },
        gaps: { type: 'array', items: { type: 'string' }, description: '缺哪类角色，写成「分类：为什么缺」' },
        estimate: { type: 'string', description: '预估，如「3 人 × 2 轮，约 2 分钟」' },
      },
      required: ['kind', 'reason', 'topic'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const kind = str(args.kind) === 'workflow' ? 'workflow' : 'meeting'
        const reason = str(args.reason).trim()
        const topic = str(args.topic).trim()
        if (!reason || !topic) return { ok: false, content: 'reason 和 topic 都不能为空：说清为什么需要、要讨论什么' }

        const roleIds = Array.isArray(args.roleIds)
          ? (args.roleIds as unknown[]).filter((id): id is string => typeof id === 'string' && Boolean(id)).slice(0, 6)
          : []
        const gaps = Array.isArray(args.gaps)
          ? (args.gaps as unknown[])
            .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
            .slice(0, 4)
            .map((item) => {
              const cut = item.search(/[：:]/)
              return cut > 0
                ? { group: item.slice(0, cut).trim(), why: item.slice(cut + 1).trim() }
                : { group: item.trim(), why: '' }
            })
          : []

        const proposal: SessionProposal = {
          kind,
          reason,
          topic,
          roleIds,
          gaps,
          estimate: str(args.estimate).trim() || undefined,
        }

        if (!ctx.emit || !ctx.taskId) {
          return { ok: false, content: '当前环境不能提议（没有界面通道），请直接用文字建议用户去会议室/工作流页操作。' }
        }
        ctx.emit({ type: 'session.proposed', taskId: ctx.taskId, proposal })

        return {
          ok: true,
          content: [
            `已把「${kind === 'meeting' ? '开会议' : '跑工作流'}」的提议卡片展示给用户：${topic}`,
            '用户会自己决定开不开。**现在先用一两句话说明你的判断**（为什么值得这么做、你希望得到什么），',
            '不要自己开始，也不要假装已经开了。',
          ].join('\n'),
          summary: `提议${kind === 'meeting' ? '会议' : '工作流'}`,
        }
      }) as Promise<ToolResult>
    },
  },

  {
    name: 'web_fetch',
    description: '抓取一个网页并转成纯文本，用于查资料。只支持 https，最多 20KB。',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string', description: 'https:// 开头的地址' } },
      required: ['url'],
    },
    async run(args, ctx) {
      return guard(async () => {
        const url = str(args.url)
        if (!url.startsWith('https://')) return { ok: false, content: '只支持 https 地址' }

        const response = await openSecure(url, {
          headers: { accept: 'text/html,text/plain,application/json', 'user-agent': 'Sagent/0.1' },
          timeoutMs: 15_000,
          signal: ctx.signal,
        })
        const status = response.statusCode ?? 0
        const contentType = String(response.headers['content-type'] ?? '(无)')
        const raw = await readAll(response, 1024 * 1024)
        const bytes = Buffer.byteLength(raw)
        if (status !== 200) return { ok: false, content: `HTTP ${status}（${bytes} 字节）` }
        /* 0 字节是「源站哑了」的典型信号：说清楚，别让它换个路径接着试 */
        if (bytes === 0) {
          return {
            ok: false,
            content: `HTTP 200 但返回 0 字节（content-type: ${contentType}）。源站可能已失效、被拦截或改版 —— 换源，不要在同一域名下反复换路径。`,
          }
        }

        const text = htmlToText(raw).slice(0, 20_000)
        return {
          ok: true,
          content: `${text || '(没有可读文本)'}\n\n（${bytes} 字节 · content-type: ${contentType}）`,
        }
      }) as Promise<ToolResult>
    },
  },
  /* 系统级：剪贴板、截图、打开、通知、Webhook、邮件、任意 HTTP */
  ...systemTools,
]

/** 粗暴但够用的 HTML → 文本：去脚本样式、去标签、压空白、解常见实体 */
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 工具注册表：内置 + MCP 共用一张表，模型看到的是合并后的清单 */
export const toolRegistry = new Map(builtinTools.map((tool) => [tool.name, tool]))

/** 兼容旧名字（测试里按名字取工具） */
export const builtinByName = toolRegistry

export function registerTools(extra: Tool[]) {
  extra.forEach((tool) => toolRegistry.set(tool.name, tool))
}

/**
 * 给模型看的工具声明（OpenAI 兼容格式的 parameters）。
 *
 * 只做「一个工具 → 一份声明」：把多个注册表拼成工具表是执行循环的事，
 * 那里还要按权限、按禁用名单过滤，放这里会变成第二个真相。
 */
export const schemaOf = (tool: Tool) => ({
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
})

export { resolveInRoot }
