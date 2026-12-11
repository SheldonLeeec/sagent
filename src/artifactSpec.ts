/**
 * 产物围栏的契约解析。纯函数，不碰 React、不碰 DOM，可离线断言。
 *
 * 模型这样写：
 *   :::artifact {"id":"apollo-flow","title":"阿波罗任务剖面","kind":"svg"}
 *   <svg viewBox="0 0 900 500">…</svg>
 *   :::
 *
 * 设计原则：**能救就救，救不了才失败。**
 *
 * 一次解析失败 = 用户看到一段裸代码，所以他刚才那句话等于白问。所以标题过长截断、
 * id 不合规重造、height 越界夹紧，都只记一条 warning 让界面如实显示，不让整块塌掉。
 * 只有「根本没有配置」「配置不是 JSON」「只有配置没有内容」三种才判失败 ——
 * 这三种是模型根本没打算给产物，救回来也是个空壳。
 */

export type ArtifactKind = 'svg' | 'html' | 'form'

export type ArtifactSpec = {
  /** 同一回答内唯一，后续指代与改写靠它 */
  id: string
  title: string
  kind: ArtifactKind
  /** 期望高度；html 以自测上报为准，svg 按 viewBox 比例 */
  height?: number
  /** kind=form 时指定内置模板名 */
  template?: string
  params: Record<string, unknown>
  /** JSON 之后的正文：SVG 标记或 HTML 片段 */
  body: string
  /** 解析时做过的修正，界面要如实显示 —— 悄悄改比不改更糟 */
  warnings: string[]
}

export type ArtifactFailure = {
  reason: 'no-meta' | 'bad-json' | 'empty-body' | 'too-large'
  detail: string
  raw: string
}

export type ArtifactResult =
  | { ok: true; spec: ArtifactSpec }
  | { ok: false; failure: ArtifactFailure }

const KINDS: ArtifactKind[] = ['svg', 'html', 'form']

/** 正文上限。超过这个量级浏览器已经开始卡，而且一定是模型失控了 */
const MAX_BODY = 200_000

/** 允许中文 id（模型爱拿标题当 id），但不允许空格、尖括号、引号 */
const ID_RE = /^[A-Za-z0-9_\u4e00-\u9fff-]{1,40}$/

const MAX_TITLE = 60
const MIN_HEIGHT = 120
const MAX_HEIGHT = 1400
const MAX_PARAMS = 30

const trimSlug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'artifact'

/**
 * 取开头的 JSON 配置。
 *
 * 模型偶尔把 JSON 折成两三行（长标题、多层 params），只认单行会把好好的产物判死。
 * 但也不能无限往下拼 —— 正文里的 `{` 会被吞掉。所以最多试 8 行，parse 成功即停。
 */
function takeMeta(lines: string[]): { meta: Record<string, unknown> | null; rest: string[]; error?: ArtifactFailure['reason'] } {
  if (!lines.length) return { meta: null, rest: lines, error: 'empty-body' }
  if (!lines[0].trim().startsWith('{')) return { meta: null, rest: lines, error: 'no-meta' }

  let acc = ''
  for (let i = 0; i < Math.min(lines.length, 8); i += 1) {
    acc += (i ? '\n' : '') + lines[i]
    try {
      const parsed: unknown = JSON.parse(acc)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { meta: null, rest: lines, error: 'bad-json' }
      }
      return { meta: parsed as Record<string, unknown>, rest: lines.slice(i + 1) }
    } catch {
      /* 还没闭合，继续拼下一行 */
    }
  }
  return { meta: null, rest: lines, error: 'bad-json' }
}

const fail = (reason: ArtifactFailure['reason'], detail: string, raw: string): ArtifactResult => ({
  ok: false,
  failure: { reason, detail, raw },
})

/**
 * 从正文内容反推 kind。
 *
 * 模型经常只写 `:::artifact {"title":"…"}` 就直接甩 SVG —— 这时按内容判，比报错有用得多。
 * 顺序不能反：先认 `<svg`，再认表单控件，剩下的都当通用 HTML。
 */
function inferKind(body: string): ArtifactKind {
  if (/^\s*<svg[\s>]/i.test(body)) return 'svg'
  if (/<(form|input|select|textarea|button)\b/i.test(body)) return 'form'
  return 'html'
}

export function parseArtifact(raw: string): ArtifactResult {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  while (lines.length && !lines[0].trim()) lines.shift()

  if (!lines.length) return fail('empty-body', '围栏是空的', raw)

  const head = takeMeta(lines)
  if (!head.meta) {
    const reason = head.error === 'empty-body' ? 'empty-body' : head.error ?? 'no-meta'
    const detail = reason === 'bad-json' ? '第一行以 { 开头，但不是合法 JSON' : '第一行不是 JSON 配置'
    return fail(reason, detail, raw)
  }

  const meta = head.meta
  const body = head.rest.join('\n').trim()
  if (!body) return fail('empty-body', '只有配置，没有内容', raw)
  if (body.length > MAX_BODY) return fail('too-large', `正文 ${body.length} 字符，超过 ${MAX_BODY}`, raw)

  const warnings: string[] = []

  /* ── kind：认不出就按内容推断 ── */
  const declared = typeof meta.kind === 'string' ? meta.kind.trim().toLowerCase() : ''
  let kind: ArtifactKind
  if ((KINDS as string[]).includes(declared)) {
    kind = declared as ArtifactKind
  } else {
    kind = inferKind(body)
    if (declared) warnings.push(`kind「${declared}」不认识，按内容判为 ${kind}`)
  }

  /* ── id：缺了就按标题造，不合规就规范化 ── */
  const rawId = typeof meta.id === 'string' ? meta.id.trim() : ''
  const rawTitle = typeof meta.title === 'string' ? meta.title.trim() : ''
  let id = rawId
  if (!id || !ID_RE.test(id)) {
    id = trimSlug(rawId || rawTitle)
    if (rawId) warnings.push(`id「${rawId}」不合规，已改为 ${id}`)
  }

  /* ── title：缺了用 id 顶，太长截断 ── */
  let title = rawTitle
  if (!title) {
    title = id
    warnings.push('缺少 title，用 id 顶替')
  } else if (title.length > MAX_TITLE) {
    title = `${title.slice(0, MAX_TITLE)}…`
    warnings.push(`title 超过 ${MAX_TITLE} 字，已截断`)
  }

  /* ── height：越界夹紧，不是数字就忽略 ── */
  let height: number | undefined
  if (meta.height !== undefined && meta.height !== null) {
    const value = Number(meta.height)
    if (Number.isFinite(value) && value > 0) {
      const clamped = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(value)))
      if (clamped !== Math.round(value)) warnings.push(`height ${Math.round(value)} 超出 ${MIN_HEIGHT}–${MAX_HEIGHT}，已夹紧到 ${clamped}`)
      height = clamped
    } else {
      warnings.push('height 不是数字，已忽略')
    }
  }

  /* ── params：只收普通对象，超量截断 ── */
  let params: Record<string, unknown> = {}
  const rawParams = meta.params
  if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
    const entries = Object.entries(rawParams as Record<string, unknown>)
    if (entries.length > MAX_PARAMS) warnings.push(`params 超过 ${MAX_PARAMS} 项，已截断`)
    params = Object.fromEntries(entries.slice(0, MAX_PARAMS))
  } else if (rawParams !== undefined) {
    warnings.push('params 不是对象，已忽略')
  }

  const template = typeof meta.template === 'string' && meta.template.trim()
    ? meta.template.trim().slice(0, 60)
    : undefined

  return {
    ok: true,
    spec: { id, title, kind, height, template, params, body, warnings },
  }
}

/**
 * 一次回答里可能有多个产物，id 撞了会让「改第二个」指向错的对象。
 * 重名时追加 -2 / -3，只在前端做，不改模型原文。
 */
export function uniqueId(spec: ArtifactSpec, taken: Set<string>): ArtifactSpec {
  if (!taken.has(spec.id)) return spec
  let n = 2
  while (taken.has(`${spec.id}-${n}`)) n += 1
  return { ...spec, id: `${spec.id}-${n}` }
}
