import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dataRoot, getProvider, resolveKey } from './config.ts'
import { openAICompatClient } from './model.ts'
import { readImage } from './images.ts'
import type { SavedImage } from './images.ts'

/**
 * 看图核对。
 *
 * 之前图注写「按标题检索所得，画面未经核对」—— 因为对话模型看不到图，只能拿到标题、
 * 尺寸和来源。而这正是「搜出来的图不对」的根因：标题写着腾龙 28-200，图里可能是
 * 一片竹林。
 *
 * 现在用视觉模型真的看一眼，回答三件事：是不是同一对象、是产品图还是实拍样片、
 * 画面里到底是什么。图注直接用它的描述，不再让对话模型猜画面。
 *
 * 成本很低：一张图最多 384 token，核实 6 张不到 3 千 token。
 */

export type ImageKind = 'sample' | 'product' | 'unrelated'

export type ImageVerdict = {
  /** 和用户要找的是不是同一个对象 */
  match: boolean
  kind: ImageKind
  /** 画面描述，直接进图注 */
  caption: string
}

/** 各家可用的视觉模型；没配密钥就跳过核对，不假装核对过 */
const VISION_MODELS: Record<string, string> = {
  deepseek: 'deepseek-v4-flash-vision-exp',
  openai: 'gpt-4o-mini',
}

type VisionTarget = { providerId: string; baseUrl: string; apiKey: string; model: string }

function pickVision(): VisionTarget | null {
  for (const [providerId, model] of Object.entries(VISION_MODELS)) {
    const provider = getProvider(providerId)
    const apiKey = provider ? resolveKey(providerId) : undefined
    if (provider && apiKey) {
      return { providerId, baseUrl: provider.baseUrl, apiKey, model }
    }
  }
  return null
}

export function visionAvailable(): boolean {
  return Boolean(pickVision())
}

/** 要样片和要产品图，判定标准不一样：前者看「是不是一张摄影作品」，后者看「有没有这台机器」 */
export function wantsSample(query: string): boolean {
  return /样片|样张|实拍|拍摄|作品|sample|shot/i.test(query)
}

const PROMPT = (query: string) => {
  const sample = wantsSample(query)
  return [
    `用户要找的图：${query}`,
    '',
    '看这张图，只输出一个 JSON 对象，不要解释、不要代码围栏：',
    '{"match":true,"kind":"sample","caption":"20 字以内的画面描述"}',
    '',
    '判定规则：',
    sample
      ? '- match：用户要看的是**这台设备拍出来的照片**。只要是一张摄影作品（人像/风光/静物实拍）就算 match，'
        + '\n  画面里没有产品本身不影响；截图、参数表、菜单、海报排版、纯文字图一律 false。'
      : '- match：这张图是否与「用户要找的东西」是同一个对象（同一型号 / 同一件作品 / 同一地点）。'
        + '\n  型号不同、主体不同、只是风格相似，一律 false。',
    '- kind：sample = 实拍/样片/现场照；product = 产品外观图/渲染图/官方图；',
    '  unrelated = 无关内容（无关风景、截图、菜单、参数表、包装盒特写）。',
    '- caption：只写你真正看见的（主体、场景、画面里的文字），sample 要注明画面里有没有这台设备。',
    '  看不清就写「画面不清晰」，不要猜型号。',
  ].join('\n')
}

export function parseVerdict(text: string): ImageVerdict | null {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const raw = JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
    const kind = raw.kind === 'sample' || raw.kind === 'product' || raw.kind === 'unrelated'
      ? raw.kind
      : 'unrelated'
    const caption = typeof raw.caption === 'string' ? raw.caption.trim().slice(0, 60) : ''
    if (!caption) return null
    return { match: raw.match === true, kind, caption }
  } catch {
    return null
  }
}

/* 同一个 URL 的图可能被不同对话反复搜到：按内容哈希缓存，别重复花钱 */
const cacheDir = () => join(dataRoot, 'image-verify')
const CACHE_DAYS = 30

async function readCache(hash: string): Promise<ImageVerdict | null> {
  try {
    const raw = await readFile(join(cacheDir(), `${hash}.json`), 'utf8')
    const parsed = JSON.parse(raw) as { verdict?: ImageVerdict; at?: number }
    if (!parsed.verdict || !parsed.at) return null
    if (Date.now() - parsed.at > CACHE_DAYS * 86_400_000) return null
    return parsed.verdict
  } catch {
    return null
  }
}

async function writeCache(hash: string, verdict: ImageVerdict): Promise<void> {
  try {
    await mkdir(cacheDir(), { recursive: true })
    await writeFile(join(cacheDir(), `${hash}.json`), JSON.stringify({ verdict, at: Date.now() }), 'utf8')
  } catch {
    /* 缓存写不进去不影响本次核对 */
  }
}

/**
 * 核对一张已下载的图。
 *
 * 失败一律返回 null（网络、模型不认识、JSON 坏了）——调用方据此退回「未核对」，
 * 绝不把「没核对」说成「核对过」。
 */
export async function verifyImage(
  saved: SavedImage,
  query: string,
  signal?: AbortSignal,
): Promise<ImageVerdict | null> {
  const target = pickVision()
  if (!target) return null

  const file = await readImage(saved.id).catch(() => null)
  if (!file) return null

  const hash = createHash('sha256').update(file.buffer).digest('hex')
  const cached = await readCache(hash)
  if (cached) return cached

  let text = ''
  try {
    for await (const chunk of openAICompatClient.stream({
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      model: target.model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: PROMPT(query) },
          { type: 'image_url', image_url: { url: `data:${file.mime};base64,${file.buffer.toString('base64')}` } },
        ],
      }],
      temperature: 0,
      maxTokens: 160,
      /* 核对是判断题，不需要它先想 200 个字 */
      reasoningEffort: 'none',
      signal,
    })) {
      if (chunk.type === 'text') text += chunk.text
    }
  } catch {
    return null
  }

  const verdict = parseVerdict(text)
  if (verdict) void writeCache(hash, verdict)
  return verdict
}

/**
 * 图片描述：给「看不到图」的对话模型用。
 *
 * 用户贴一张图，模型本身没有视觉能力；这里先用视觉模型把图讲清楚
 * （主体、场景、画面文字、构图），再把描述拼进对话。比让模型猜可靠得多。
 * 同一张图按内容哈希缓存，反复提到不会重复花钱。
 */

const DESCRIBE_PROMPT = [
  '用中文详细描述这张图，供一个看不到图的助手理解。',
  '写清：主体是什么、场景在哪、画面里出现的文字（原样抄下来）、构图与风格。',
  '不要猜测型号、身份或拍摄地点；看不清就说看不清。200 字以内。',
].join('\n')

export async function describeImage(imageId: string, signal?: AbortSignal, force = false): Promise<string> {
  const target = pickVision()
  if (!target) return ''

  const file = await readImage(imageId).catch(() => null)
  if (!file) return ''

  const hash = createHash('sha256').update(file.buffer).digest('hex')
  const cachePath = join(cacheDir(), `desc-${hash}.json`)
  if (!force) {
    try {
      const cached = JSON.parse(await readFile(cachePath, 'utf8')) as { text?: string; at?: number }
      if (cached.text && cached.at && Date.now() - cached.at < CACHE_DAYS * 86_400_000) return cached.text
    } catch { /* 没缓存 */ }
  }

  let text = ''
  try {
    for await (const chunk of openAICompatClient.stream({
      baseUrl: target.baseUrl,
      apiKey: target.apiKey,
      model: target.model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: DESCRIBE_PROMPT },
          { type: 'image_url', image_url: { url: `data:${file.mime};base64,${file.buffer.toString('base64')}` } },
        ],
      }],
      temperature: 0.2,
      maxTokens: 400,
      reasoningEffort: 'none',
      signal,
    })) {
      if (chunk.type === 'text') text += chunk.text
    }
  } catch {
    return ''
  }

  const cleaned = text.trim().slice(0, 800)
  if (cleaned) {
    try {
      await mkdir(cacheDir(), { recursive: true })
      await writeFile(cachePath, JSON.stringify({ text: cleaned, at: Date.now() }), 'utf8')
    } catch { /* 缓存失败不影响本次 */ }
  }
  return cleaned
}
