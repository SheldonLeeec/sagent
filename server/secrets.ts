import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 密钥存储：只落本地磁盘，权限 0600，永不通过接口回传值。
 * 位置固定为 <repo>/.data/secrets.json —— 已在 .gitignore 里。
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const file = join(root, '.data', 'secrets.json')

type Store = Record<string, string>

function read(): Store {
  try {
    const raw = readFileSync(file, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Store) : {}
  } catch {
    return {}
  }
}

function write(store: Store) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(store, null, 2), { mode: 0o600 })
}

export function listStored(): string[] {
  return Object.keys(read())
}

export function getKey(providerId: string): string | undefined {
  return read()[providerId]
}

export function setKey(providerId: string, key: string) {
  const store = read()
  store[providerId] = key
  write(store)
}

export function clearKey(providerId: string) {
  const store = read()
  delete store[providerId]
  write(store)
}

/** 环境变量里已配置的密钥名（只回名字，不回值） */
export function envKeyNames(): string[] {
  return Object.keys(process.env).filter((name) => /_API_KEY$/.test(name) && Boolean(process.env[name]))
}
