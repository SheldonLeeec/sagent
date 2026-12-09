import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 服务端配置：provider 列表 + 密钥。
 *
 * 位置优先级：`SAGENT_DATA_DIR` > `<repo>/.data`（开发）> 打包后换 %APPDATA%。
 * 权限：目录 0700、文件 0600。密钥明文，靠系统盘加密兜底 ——
 * 真正的加密（DPAPI / Keychain / safeStorage）留到 Electron 阶段，现在做只是安全错觉。
 *
 * 三条硬规则：
 * 1. 密钥永不回传，只回「有没有 / 从哪来 / 后四位」。
 * 2. 密钥与 host 绑定：地址换了 host，旧密钥立刻失效。
 * 3. 所有出站文本在落日志前过 scrub。
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const dataDir = process.env.SAGENT_DATA_DIR ?? join(root, '.data')
const file = join(dataDir, 'config.json')

export type ProviderRecord = {
  id: string
  name: string
  baseUrl: string
  models: string[]
  defaultModel: string
  /**
   * 深度模式默认用的推理模型。
   *
   * 单独一个字段而不是按名字猜（`-reasoner` 这种）：不同厂商的命名没有约定，
   * 猜错就会在深度模式下悄悄换成一个不存在的模型。
   * 没配就继续用用户选的模型 —— 宁可不切，也不能把主流程切坏。
   */
  reasoningModel?: string
}

type Secret = { key: string; host: string }

type Config = { providers: ProviderRecord[]; secrets: Record<string, Secret> }

const seed: ProviderRecord[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    defaultModel: 'deepseek-chat',
    /* 实测 deepseek-reasoner 支持工具调用（2026-12-09 用 get_time 探针验证过） */
    reasoningModel: 'deepseek-reasoner',
  },
]

const empty = (): Config => ({ providers: seed.map((item) => ({ ...item })), secrets: {} })

function read(): Config {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<Config>
    const providers = Array.isArray(parsed.providers) && parsed.providers.length
      ? parsed.providers.map(withSeedDefaults)
      : empty().providers
    const secrets = parsed.secrets && typeof parsed.secrets === 'object' ? parsed.secrets : {}
    return { providers, secrets }
  } catch {
    return empty()
  }
}

/**
 * 老配置文件补新字段。
 *
 * 不这么做的话，`reasoningModel` 只对「新装的用户」生效 —— 已经存在 config.json 的人
 * 永远拿不到深度模式的那个模型，而且没有任何提示。只补缺失的字段，用户改过的一律不动。
 */
function withSeedDefaults(provider: ProviderRecord): ProviderRecord {
  if (provider.reasoningModel) return provider
  const known = seed.find((item) => item.id === provider.id)
  return known?.reasoningModel ? { ...provider, reasoningModel: known.reasoningModel } : provider
}

function write(config: Config) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {
    /* Windows 上 chmod 语义有限，忽略 */
  }
}

/** 会议记录等运行数据也放这个目录，测试里可以用 SAGENT_DATA_DIR 隔离 */
export const dataRoot = dataDir

/**
 * 这一轮用哪个模型。
 *
 * 只在「用户没有特意选别的模型」时才切到推理模型：他手动选了别的，就是想要那个。
 * 没配 reasoningModel 的 provider 原样返回 —— 深度模式不等于一定要换模型。
 */
export function modelForDepth(provider: ProviderRecord, requested: string, depth: 'fast' | 'deep'): string {
  if (depth !== 'deep') return requested
  if (!provider.reasoningModel) return requested
  if (requested !== provider.defaultModel) return requested
  return provider.reasoningModel
}

export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host
  } catch {
    return ''
  }
}

export function envNameOf(id: string): string {
  return `${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`
}

export function listProviders(): ProviderRecord[] {
  return read().providers
}

export function getProvider(id: string): ProviderRecord | undefined {
  return read().providers.find((item) => item.id === id)
}

export type ProviderPatch = Partial<Omit<ProviderRecord, 'id'>>

/** 基础校验。完整的出站校验（解析到私网、重定向）在请求时做，见 egress.ts。 */
function normalize(id: string, patch: ProviderPatch, current?: ProviderRecord): ProviderRecord {
  const next: ProviderRecord = {
    id,
    name: (patch.name ?? current?.name ?? id).trim() || id,
    baseUrl: (patch.baseUrl ?? current?.baseUrl ?? '').trim(),
    models: patch.models ?? current?.models ?? [],
    defaultModel: patch.defaultModel ?? current?.defaultModel ?? '',
  }

  if (!next.baseUrl) throw new Error('baseUrl 不能为空')
  if (!next.baseUrl.startsWith('https://')) throw new Error('baseUrl 必须是 https')
  if (!next.models.length) throw new Error('models 不能为空')
  if (!next.models.includes(next.defaultModel)) throw new Error('defaultModel 必须属于 models')

  return next
}

export function upsertProvider(id: string, patch: ProviderPatch): ProviderRecord {
  const config = read()
  const current = config.providers.find((item) => item.id === id)
  const next = normalize(id, patch, current)

  /* 地址换了 host，旧密钥立刻失效：否则等于「改个地址就把密钥发到我控制的服务器」 */
  if (current && hostOf(current.baseUrl) !== hostOf(next.baseUrl)) {
    delete config.secrets[id]
  }

  config.providers = current
    ? config.providers.map((item) => (item.id === id ? next : item))
    : [...config.providers, next]
  write(config)
  return next
}

export type KeyState = { configured: boolean; source: 'env' | 'config' | null; hint?: string }

const mask = (key: string) => (key.length <= 4 ? '••••' : `••••${key.slice(-4)}`)

export function keyState(id: string): KeyState {
  const env = process.env[envNameOf(id)]
  if (env) return { configured: true, source: 'env', hint: mask(env) }

  const provider = getProvider(id)
  const secret = read().secrets[id]
  if (!secret) return { configured: false, source: null }

  /* host 变了就视为失效，即使文件里还留着旧值 */
  if (provider && secret.host !== hostOf(provider.baseUrl)) return { configured: false, source: null }
  return { configured: true, source: 'config', hint: mask(secret.key) }
}

/** 服务端内部用：拿到真正要发出去的密钥。环境变量优先。 */
export function resolveKey(id: string): string | undefined {  const env = process.env[envNameOf(id)]
  if (env) return env
  if (!keyState(id).configured) return undefined
  return read().secrets[id]?.key
}

export function setSecret(id: string, key: string) {
  const provider = getProvider(id)
  if (!provider) throw new Error(`unknown provider: ${id}`)
  const config = read()
  config.secrets[id] = { key, host: hostOf(provider.baseUrl) }
  write(config)
}

export function clearSecret(id: string) {
  const config = read()
  delete config.secrets[id]
  write(config)
}

export function removeProvider(id: string) {
  const config = read()
  if (config.providers.length <= 1) throw new Error('至少保留一个 provider')
  config.providers = config.providers.filter((item) => item.id !== id)
  delete config.secrets[id]
  write(config)
}

/** 落日志 / 落事件前统一擦除，不靠「记得别打日志」 */
export function scrub(text: string): string {
  return text.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
}
