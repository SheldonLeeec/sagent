import { isAbsolute, relative, resolve, sep } from 'node:path'
import { readdir, stat } from 'node:fs/promises'

/**
 * 路径监狱：所有文件操作都必须落在工作区内。
 *
 * 三道检查缺一不可：
 * 1. 绝对路径必须落在 root 之下（`..` 逃逸在这里被消掉）；
 * 2. 符号链接要跟随真实路径再查一次，否则建个软链就绕出去了；
 * 3. 大小写与分隔符统一后再比较（Windows 上 `C:\A` 与 `c:\a` 是同一个）。
 */

export class PathDenied extends Error {}

const norm = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

export function resolveInRoot(root: string, input: string): string {
  const base = resolve(root)
  const target = isAbsolute(input) ? resolve(input) : resolve(base, input)

  if (!norm(target).startsWith(norm(base))) {
    throw new PathDenied(`拒绝访问工作区之外的路径：${input}`)
  }
  return target
}

/** 跟随符号链接后再校验一次 */
export async function realPathInRoot(root: string, input: string): Promise<string> {
  const target = resolveInRoot(root, input)
  const base = resolve(root)
  try {
    const { realpath } = await import('node:fs/promises')
    const real = await realpath(target)
    if (!norm(real).startsWith(norm(base))) {
      throw new PathDenied(`符号链接指向工作区之外：${input}`)
    }
    return real
  } catch (error) {
    if (error instanceof PathDenied) throw error
    /* 目标就是工作区根目录本身：根还没建也算合法，否则「list_dir .」会被判越界 */
    if (norm(target) === norm(base)) return target
    /* 文件还不存在（准备新建）时，校验父目录即可 */
    const parent = resolve(target, '..')
    const realParent = await realpathSafe(parent)
    if (!norm(realParent).startsWith(norm(base))) {
      throw new PathDenied(`目标目录在工作区之外：${input}`)
    }
    return target
  }
}

async function realpathSafe(path: string): Promise<string> {
  try {
    const { realpath } = await import('node:fs/promises')
    return await realpath(path)
  } catch {
    return path
  }
}

export const relPath = (root: string, absolute: string) =>
  relative(root, absolute).replace(/\\/g, '/') || '.'

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'target', 'venv', '.venv'])

/** 极简 glob：支持 `*` `**` `?`，够用且不引依赖 */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  let out = ''
  for (let i = 0; i < normalized.length; i++) {
    const char = normalized[i]
    if (char === '*') {
      if (normalized[i + 1] === '*') {
        out += '.*'
        i += 1
        if (normalized[i + 1] === '/') i += 1
      } else {
        out += '[^/]*'
      }
    } else if (char === '?') {
      out += '[^/]'
    } else if ('\\^$.|+()[]{}'.includes(char)) {
      out += `\\${char}`
    } else {
      out += char
    }
  }
  return new RegExp(`^${out}$`, 'i')
}

export type WalkedFile = { path: string; rel: string; size: number; mtime: number }

/** 遍历工作区，跳过依赖与构建目录，带数量上限 */
export async function walk(root: string, limit = 5000): Promise<WalkedFile[]> {
  const base = resolve(root)
  const files: WalkedFile[] = []
  const stack = [base]

  while (stack.length && files.length < limit) {
    const dir = stack.pop()!
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.env.example') continue
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const info = await stat(full)
        files.push({ path: full, rel: relPath(base, full), size: info.size, mtime: info.mtimeMs })
      } catch {
        /* 权限不足就跳过 */
      }
      if (files.length >= limit) break
    }
  }

  return files
}

export { sep }
