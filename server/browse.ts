import { readdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { existsSync } from 'node:fs'

/**
 * 目录浏览：给「新建工作区」一个不依赖系统弹窗的选择器。
 *
 * 为什么不用原生对话框：那东西要窗口站和桌面，服务一旦被后台启动（没有交互桌面），
 * 对话框会创建成功但永远不可见 —— 用户只看到「等待选择…」，第二次点还被拒。
 * 这个接口只读目录名，在任何启动方式下都成立。
 *
 * 只列目录，不列文件：选的是工作区根，不是某个文件。
 */

export type BrowseEntry = { name: string; path: string }
export type BrowseResult = {
  /** 当前目录的绝对路径；空串表示「还没选，正在列盘符」 */
  path: string
  /** 上一级；已经到根（盘符）时为 null */
  parent: string | null
  dirs: BrowseEntry[]
  /** 只在 path 为空时有值 */
  drives: BrowseEntry[]
}

/** Windows 盘符：只收真实存在的，A:/B: 这种软驱位常常不存在 */
function listDrives(): BrowseEntry[] {
  const drives: BrowseEntry[] = []
  for (let code = 65; code <= 90; code += 1) {
    const letter = String.fromCharCode(code)
    const root = `${letter}:\\`
    if (existsSync(root)) drives.push({ name: `${letter}:`, path: root })
  }
  return drives
}

/**
 * 英文名在前、中文名在后，各自按字典序 —— 和资源管理器给人的预期一致。
 * 直接 localeCompare('zh-Hans-CN') 会把中文排到英文前面（「中文目录」跑到 alpha 前），
 * 混排时看起来像没排序。
 */
function nameSort(left: string, right: string): number {
  const latin = (value: string) => /^[\x00-\x7F]/.test(value)
  if (latin(left) !== latin(right)) return latin(left) ? -1 : 1
  return left.localeCompare(right, 'zh-Hans-CN', { numeric: true })
}

export async function browseDirectory(input?: string): Promise<BrowseResult> {
  const raw = (input ?? '').trim()

  /* 空路径 = 首页：列盘符。Windows 之外没有盘符概念，直接从根开始 */
  if (!raw) {
    const drives = process.platform === 'win32' ? listDrives() : []
    if (!drives.length) {
      const root = process.platform === 'win32' ? 'C:\\' : '/'
      return browseDirectory(root)
    }
    return { path: '', parent: null, dirs: [], drives }
  }

  if (!isAbsolute(raw)) throw new Error('需要一个绝对路径')
  const full = resolve(raw)
  const info = await stat(full).catch(() => null)
  if (!info) throw new Error('这个目录不存在')
  if (!info.isDirectory()) throw new Error('这不是一个目录')

  const entries = await readdir(full, { withFileTypes: true }).catch(() => [])
  const dirs = entries
    /* 系统隐藏目录（$Recycle.Bin、System Volume Information）列出来只是噪音 */
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('$'))
    .map((entry) => ({ name: entry.name, path: resolve(full, entry.name) }))
    .sort((left, right) => nameSort(left.name, right.name))

  const parent = dirname(full)
  return {
    path: full,
    parent: parent === full ? null : parent,
    dirs,
    drives: [],
  }
}
