/**
 * 表单产物的契约与取值。纯函数，不碰 React、不碰 DOM。
 *
 * 这一类产物和另外三类（叙事 / 设计 / 实验）的根本区别：**用户往里面写东西**。
 * 所以它的正文不是 HTML，是 **JSON 字段定义** —— 布局、样式、校验、提交都由宿主负责，
 * 模型只声明「我要问什么」。理由三条：
 *
 * 1. 模型写 HTML 表单一定会跑偏：原生 radio 的默认样式和主界面打架，
 *    label 的 for 会连错，提交后无法序列化。
 * 2. 序列化必须可靠。表单答完要把答案变回一句话发进对话，
 *    这件事不能交给模型现写 —— 它会漏项。
 * 3. 校验必须挡在前面。多选至少一项、滑块夹紧到区间，这些是代码的事。
 *
 * 模型这样写：
 *   :::artifact {"id":"clarify-style","title":"三个问题定下方案","kind":"form"}
 *   {"fields":[{"key":"style","type":"choice","label":"风格","options":["极简","丰富"]}],
 *    "submit":"按这个来","note":"选完我直接开始，不再追问"}
 *   :::
 *
 * **模板只在需要领域推导时才用**（六爻要算出卦名）。普通的追问一律走通用字段 ——
 * 通用字段够用的场合逼模型去调模板，等于把简单事情做复杂。
 */

export type FormOption = { value: string; label: string; hint?: string }

export type FormField =
  | {
    type: 'choice'; key: string; label: string; hint?: string
    options: FormOption[]; value: string; required: boolean
  }
  | {
    type: 'multi'; key: string; label: string; hint?: string
    options: FormOption[]; value: string[]; required: boolean; min: number; max: number
  }
  | {
    type: 'scale'; key: string; label: string; hint?: string
    min: number; max: number; value: number; low: string; high: string; required: boolean
  }
  | {
    type: 'slider'; key: string; label: string; hint?: string
    min: number; max: number; step: number; value: number; unit: string; required: boolean
  }
  | {
    type: 'text'; key: string; label: string; hint?: string
    value: string; placeholder: string; multiline: boolean; maxLength: number; required: boolean
  }
  | {
    type: 'matrix'; key: string; label: string; hint?: string
    rows: FormOption[]; columns: FormOption[]; value: Record<string, string>; required: boolean
  }

export type FormSchema = {
  fields: FormField[]
  /** 提交按钮上的字。默认「提交」 */
  submit: string
  /** 表格下方的一句说明，交代「提交之后会怎样」 */
  note: string
  /** 内置模板名；空表示走通用字段 */
  template?: string
  warnings: string[]
}

export type FormResult =
  | { ok: true; schema: FormSchema }
  | { ok: false; detail: string }

export type FormValues = Record<string, unknown>

const FIELD_LIMIT = 12
const MAX_LABEL = 80
const MAX_OPTIONS = 12
const MAX_TEXT = 600

const str = (value: unknown, max = MAX_LABEL): string =>
  typeof value === 'string' ? value.trim().slice(0, max) : ''

const num = (value: unknown, fallback: number): number => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/**
 * options 支持两种写法：
 *   ["极简","丰富"]                        ← 模型最爱写这个
 *   [{value:"min",label:"极简",hint:"…"}]  ← 需要稳定的取值时
 * 只认前者的模型很多，硬要求对象写法会白丢一半表单。
 */
function readOptions(raw: unknown): FormOption[] {
  if (!Array.isArray(raw)) return []
  const out: FormOption[] = []
  for (const item of raw.slice(0, MAX_OPTIONS)) {
    if (typeof item === 'string' || typeof item === 'number') {
      const label = String(item).trim().slice(0, MAX_LABEL)
      if (label) out.push({ value: label, label })
      continue
    }
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>
      const label = str(obj.label) || str(obj.value)
      if (!label) continue
      const value = str(obj.value) || label
      const hint = str(obj.hint) || undefined
      out.push({ value, label, ...(hint ? { hint } : {}) })
    }
  }
  return out
}

/** 一行 / 一列的表头，同样两种写法 */
function readAxis(raw: unknown): FormOption[] {
  return readOptions(raw)
}

function buildField(raw: unknown): FormField | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const f = raw as Record<string, unknown>
  const type = str(f.type, 20).toLowerCase()
  const key = (str(f.key, 40) || str(f.id, 40)).replace(/[^A-Za-z0-9_-]/g, '')
  const label = str(f.label) || key
  if (!key) return null
  const hint = str(f.hint, 120) || undefined
  /* 缺省必填 —— 追问表单里，用户不答的那个问题通常是模型白问了 */
  const required = f.required !== false

  if (type === 'choice') {
    const options = readOptions(f.options)
    if (!options.length) return null
    const value = str(f.default ?? f.value) || ''
    return { type, key, label, options, value, required, ...(hint ? { hint } : {}) }
  }

  if (type === 'multi') {
    const options = readOptions(f.options)
    if (!options.length) return null
    const rawValue = Array.isArray(f.default) ? f.default : Array.isArray(f.value) ? f.value : []
    const value = rawValue.map((item) => str(item)).filter((item) => options.some((o) => o.value === item))
    const min = Math.max(0, Math.round(num(f.min, required ? 1 : 0)))
    const max = Math.max(min, Math.round(num(f.max, options.length)))
    return { type, key, label, options, value, required, min, max, ...(hint ? { hint } : {}) }
  }

  if (type === 'scale') {
    const min = Math.round(num(f.min, 1))
    const max = Math.round(num(f.max, 5))
    const lo = Math.min(min, max)
    const hi = Math.max(min, max)
    const value = Math.min(hi, Math.max(lo, Math.round(num(f.default ?? f.value, Math.round((lo + hi) / 2)))))
    return {
      type, key, label, min: lo, max: hi, value, required,
      /* 两端极值的语义必须写出来，否则 1–5 只是五个数字 */
      low: str(f.low, 20) || String(lo),
      high: str(f.high, 20) || String(hi),
      ...(hint ? { hint } : {}),
    }
  }

  if (type === 'slider') {
    const min = num(f.min, 0)
    const max = num(f.max, 100)
    const lo = Math.min(min, max)
    const hi = Math.max(min, max)
    const step = Math.max(0.01, Math.abs(num(f.step, 1)))
    const value = Math.min(hi, Math.max(lo, num(f.default ?? f.value, lo)))
    return { type, key, label, min: lo, max: hi, step, value, unit: str(f.unit, 8), required, ...(hint ? { hint } : {}) }
  }

  if (type === 'text') {
    return {
      type, key, label, required,
      value: str(f.default ?? f.value, MAX_TEXT),
      placeholder: str(f.placeholder, 60),
      multiline: f.multiline === true,
      maxLength: Math.min(MAX_TEXT, Math.max(20, Math.round(num(f.maxLength, 120)))),
      ...(hint ? { hint } : {}),
    }
  }

  if (type === 'matrix') {
    const rows = readAxis(f.rows)
    const columns = readAxis(f.columns)
    if (!rows.length || !columns.length) return null
    const rawValue = f.default && typeof f.default === 'object' ? (f.default as Record<string, unknown>) : {}
    const value: Record<string, string> = {}
    for (const row of rows) {
      const pick = str(rawValue[row.value])
      if (pick && columns.some((column) => column.value === pick)) value[row.value] = pick
    }
    return { type, key, label, rows, columns, value, required, ...(hint ? { hint } : {}) }
  }

  return null
}

/** 模型偶尔把 JSON 包进 ``` 围栏，或者前后多一句废话。只认第一个完整花括号块 */
function pickJson(text: string): string {
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) return trimmed
  const start = trimmed.indexOf('{')
  if (start < 0) return ''
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; continue }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return trimmed.slice(start, i + 1)
    }
  }
  return ''
}

export function parseForm(body: string): FormResult {
  const json = pickJson(body)
  if (!json) return { ok: false, detail: '表单正文里找不到 JSON' }

  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return { ok: false, detail: '表单 JSON 不合法' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, detail: '表单配置必须是对象' }
  }

  const root = parsed as Record<string, unknown>
  const warnings: string[] = []
  const rawFields = Array.isArray(root.fields)
    ? root.fields
    : Array.isArray(root.items) ? root.items : []

  if (!rawFields.length) return { ok: false, detail: '表单里没有任何字段' }
  if (rawFields.length > FIELD_LIMIT) warnings.push(`字段超过 ${FIELD_LIMIT} 个，已截断`)

  const fields: FormField[] = []
  let dropped = 0
  for (const raw of rawFields.slice(0, FIELD_LIMIT)) {
    const field = buildField(raw)
    if (field) fields.push(field)
    else dropped += 1
  }
  if (dropped) warnings.push(`${dropped} 个字段配置有问题，已丢弃`)
  if (!fields.length) return { ok: false, detail: '所有字段配置都有问题' }

  /* key 撞了会让取值互相覆盖 */
  const seen = new Set<string>()
  const unique = fields.map((field) => {
    if (!seen.has(field.key)) { seen.add(field.key); return field }
    const next = `${field.key}-2`
    seen.add(next)
    return { ...field, key: next }
  })

  return {
    ok: true,
    schema: {
      fields: unique,
      submit: str(root.submit, 16) || '提交',
      note: str(root.note, 160),
      template: str(root.template, 40) || undefined,
      warnings,
    },
  }
}

/** 默认值表，也是「重置」用的那一份 */
export function initialValues(schema: FormSchema): FormValues {
  const values: FormValues = {}
  for (const field of schema.fields) {
    if (field.type === 'multi') values[field.key] = [...field.value]
    else if (field.type === 'matrix') values[field.key] = { ...field.value }
    else values[field.key] = field.value
  }
  return values
}

/** 缺哪几个必填项。空数组表示可以提交 */
export function missingFields(schema: FormSchema, values: FormValues): string[] {
  const missing: string[] = []
  for (const field of schema.fields) {
    if (!field.required) continue
    const value = values[field.key]
    if (field.type === 'multi') {
      const picked = Array.isArray(value) ? value.length : 0
      if (picked < Math.max(1, field.min)) missing.push(field.label)
      continue
    }
    if (field.type === 'matrix') {
      const answers = value && typeof value === 'object' ? (value as Record<string, string>) : {}
      if (field.rows.some((row) => !answers[row.value])) missing.push(field.label)
      continue
    }
    if (field.type === 'text') {
      if (!String(value ?? '').trim()) missing.push(field.label)
      continue
    }
    if (field.type === 'choice') {
      if (!String(value ?? '')) missing.push(field.label)
      continue
    }
    /* scale / slider 一定有值 */
  }
  return missing
}

const labelOf = (options: FormOption[], value: string): string =>
  options.find((option) => option.value === value)?.label ?? value

/**
 * 答案 → 一句人话。
 *
 * 不发明文协议（比如 `{"style":"min"}`）。理由：这条消息会显示在对话里，
 * 用户要能读懂、能复制、能改一个字重发。JSON 进了对话流就只是噪音。
 */
export function describeAnswers(schema: FormSchema, values: FormValues): string {
  const parts: string[] = []
  for (const field of schema.fields) {
    const value = values[field.key]
    if (field.type === 'choice') {
      if (value) parts.push(`${field.label}：${labelOf(field.options, String(value))}`)
      continue
    }
    if (field.type === 'multi') {
      const picked = (Array.isArray(value) ? value : []).map((item) => labelOf(field.options, String(item)))
      if (picked.length) parts.push(`${field.label}：${picked.join('、')}`)
      continue
    }
    if (field.type === 'scale') {
      parts.push(`${field.label}：${value}/${field.max}`)
      continue
    }
    if (field.type === 'slider') {
      parts.push(`${field.label}：${value}${field.unit}`)
      continue
    }
    if (field.type === 'text') {
      const text = String(value ?? '').trim()
      if (text) parts.push(`${field.label}：${text}`)
      continue
    }
    if (field.type === 'matrix') {
      const answers = (value && typeof value === 'object' ? value : {}) as Record<string, string>
      const rows = field.rows
        .filter((row) => answers[row.value])
        .map((row) => `${row.label}=${labelOf(field.columns, answers[row.value])}`)
      if (rows.length) parts.push(`${field.label}：${rows.join(' · ')}`)
    }
  }
  /* 前缀不用冒号：后面每个字段自带一个，连着两个冒号读起来别扭 */
  return parts.length ? `已选 —— ${parts.join(' · ')}` : ''
}

/**
 * 表单内容指纹。用来判断「这一版选的和上一版是不是同一张表」，
 * 也用来在会话里恢复上次的填写（表变了就别恢复，免得填到别的题上）。
 */
export function formFingerprint(schema: FormSchema): string {
  return schema.fields.map((field) => `${field.type}:${field.key}`).join('|')
}
