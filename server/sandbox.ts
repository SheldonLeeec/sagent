/**
 * 命令预检：在把它交给 shell 之前，先判断它会不会造成不可逆的破坏。
 *
 * 为什么不是「真正的沙箱」：容器/WSL 命名空间才能限制文件和网络，
 * 那是下一步。这里先把**几乎肯定出事**的命令挡在门外 —— 一次 `rm -rf /`
 * 就够了，不需要它成功一次才知道危险。
 *
 * 分级只做三档，宁可少挡也不误杀：
 * - danger：直接拒。清根目录、格式化、远程脚本管道执行、系统目录写入。
 * - caution：允许，但记审计，并在结果里提示「这条有副作用」。
 * - safe：其余。
 */

import { execFileSync } from 'node:child_process'

export type RiskLevel = 'safe' | 'caution' | 'danger'

export type CommandRisk = {
  level: RiskLevel
  /** 命中的规则名，展示给用户 */
  hits: string[]
  /** 给模型看的替代建议：拒绝之后总得告诉它还能怎么做 */
  advice?: string
}

type Rule = {
  name: string
  level: RiskLevel
  test: RegExp
  advice?: string
}

/**
 * 规则故意写得窄：只匹配「明确要命」的形态。
 * 太宽的规则会把 `rm -rf ./dist` 这种正常清理也拦掉，工具就不好用了。
 */
const RULES: Rule[] = [
  /* ---- 会毁掉系统或整个仓库的 ---- */
  {
    name: '递归删除根目录或家目录',
    level: 'danger',
    test: /\brm\s+(-[a-z]*[rf][a-z]*\s+)+(\/|~|\$HOME|\.)(\s|$|\*)/i,
    advice: '要清理产物请指定具体目录（如 rm -rf ./dist）；要删文件用工作区内的相对路径',
  },
  {
    name: '删除当前目录全部内容',
    level: 'danger',
    test: /\brm\s+(-[a-z]*[rf][a-z]*\s+)+\.\/?\*?\s*$/i,
    advice: '写清要删的具体路径，不要用通配符扫整个目录',
  },
  {
    name: 'Windows 递归强删盘符',
    level: 'danger',
    test: /\b(rd|rmdir)\s+\/s\s+\/q\s+[a-z]:\\?\s*$/i,
  },
  {
    name: '格式化或分区',
    level: 'danger',
    test: /\b(format\s+[a-z]:|mkfs(\.\w+)?\s|diskpart|fdisk\s)/i,
  },
  {
    name: '直接写裸设备',
    level: 'danger',
    test: /\bdd\s+[^\n]*\bof=\/dev\//i,
  },
  {
    name: 'fork 炸弹',
    level: 'danger',
    test: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  },

  /* ---- 把远程内容直接交给 shell 执行 ---- */
  {
    name: '远程脚本管道执行',
    level: 'danger',
    test: /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/i,
    advice: '先把脚本下载到工作区，读一遍再执行',
  },
  {
    name: 'PowerShell 编码命令 / 内存执行',
    level: 'danger',
    test: /(powershell|pwsh)[^\n]*(\s-enc(odedcommand)?\b|\s-c\s+[^\n]*\b(iex|invoke-expression)\b)/i,
    advice: '把命令写成脚本文件，读完再跑；不要用编码串绕过阅读',
  },

  /* ---- 写系统目录 ---- */
  {
    name: '写入系统目录',
    level: 'danger',
    test: /(>\s*\/(etc|bin|usr|boot|sys)\/|>>\s*\/(etc|bin|usr|boot|sys)\/|>\s*[a-z]:\\windows\\)/i,
  },
  {
    name: '提权',
    level: 'danger',
    test: /(^|[\s;&|])(sudo|doas|runas)\s/i,
    advice: '这个工作区不需要提权；如果确实需要，请你自己在终端执行',
  },

  /* ---- 有副作用但常见：允许，记审计 ---- */
  {
    name: '访问网络',
    level: 'caution',
    test: /\b(curl|wget|invoke-webrequest|iwr|nc|telnet|ssh|scp)\b/i,
  },
  {
    name: '安装依赖',
    level: 'caution',
    test: /\b(npm\s+(i|install|ci)|pnpm\s+(i|add)|yarn\s+add|pip\s+install|apt(-get)?\s+install|brew\s+install|winget\s+install|choco\s+install)\b/i,
  },
  {
    name: '破坏性 git 操作',
    level: 'caution',
    test: /\bgit\s+(push\s+[^\n]*--force|reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s)/i,
  },
  {
    name: '删除文件',
    level: 'caution',
    test: /\b(rm|del|unlink|rimraf)\s/i,
  },
]

export function assessCommand(command: string): CommandRisk {
  const hits: string[] = []
  let level: RiskLevel = 'safe'
  let advice: string | undefined

  for (const rule of RULES) {
    if (!rule.test.test(command)) continue
    hits.push(rule.name)
    /* danger 一票否决；caution 只是抬到 caution，不会盖掉 danger */
    if (rule.level === 'danger') {
      level = 'danger'
      advice = advice ?? rule.advice
    } else if (level === 'safe') {
      level = 'caution'
    }
  }

  return { level, hits, advice }
}

/**
 * 子进程能拿到的环境变量。
 *
 * 为什么不用 `process.env` 全量继承：那个环境里有模型密钥。
 * 一条 `printenv` 或 `env` 就把它抄走了，再配合出网就送出去了。
 * 白名单按「跑构建/测试需要什么」来定，不按「方便」来定。
 */
const ENV_ALLOW = [
  'PATH', 'Path', 'PATHEXT', 'SYSTEMROOT', 'SystemRoot', 'WINDIR',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'COMSPEC', 'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE',
  'LANG', 'LC_ALL', 'TZ',
  /* 构建工具常读的 */
  'NODE_ENV', 'CI',
]

export function sandboxEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of ENV_ALLOW) {
    const value = source[key]
    if (typeof value === 'string') env[key] = value
  }
  /* Windows 上没有 SYSTEMROOT 时部分程序起不来，补一个兜底 */
  if (!env.SystemRoot && !env.SYSTEMROOT) env.SystemRoot = 'C:\\Windows'
  return env
}

/** 杀进程树：只杀 shell 本身的话，它起的子进程会变孤儿继续跑 */
export function killTree(pid: number | undefined): void {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      /* 同步调用，确保 run_command 返回前子树已经收干净 */
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      process.kill(-pid, 'SIGKILL')
    }
  } catch {
    /* 进程可能已经退出 */
  }
}

/**
 * 审计：每条命令都留一条记录，包括被拦下的。
 *
 * 只记命中规则和前 200 字命令，不记完整输出 —— 输出里可能带着密钥或用户数据，
 * 审计本身不该成为新的泄露面。
 */
export async function appendAudit(entry: {
  at: number
  command: string
  level: RiskLevel
  hits: string[]
  exit?: number | null
  blocked?: boolean
}): Promise<void> {
  try {
    const { dataRoot } = await import('./config.ts')
    const { appendFile, mkdir } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const dir = join(dataRoot, 'audit')
    await mkdir(dir, { recursive: true })
    await appendFile(join(dir, 'commands.jsonl'), `${JSON.stringify({ ...entry, command: entry.command.slice(0, 200) })}\n`, 'utf8')
  } catch {
    /* 审计失败不能影响主流程 */
  }
}
