import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ArtifactSpec } from './artifactSpec.ts'
import {
  describeAnswers, formFingerprint, initialValues, missingFields, parseForm,
} from './artifactForm.ts'
import type { FormField, FormOption, FormSchema, FormValues } from './artifactForm.ts'
import { displayLines, LINE_NAMES, readLiuyao } from './formLiuyao.ts'
import type { Draw, LiuyaoReading } from './formLiuyao.ts'
import { useArtifactContext } from './artifactContext.ts'

/**
 * 表单产物：用户往里填，提交后答案作为一条用户消息回到对话里。
 *
 * 这是四类产物里唯一「用户 → 模型」方向的一类。做对了省掉一轮往返
 * （模型本来要问「你偏好哪种」，现在一次点完），做错了就是让用户手填 JSON。
 *
 * 三条硬约束，写在代码里而不是文档里：
 * 1. **不替用户填**。起卦的随机必须用户自己抛，所有默认值只是初始态，不是答案。
 * 2. **提交后不可改**。答案一旦成为对话的一部分，它就是历史，改历史要靠「重新填」。
 * 3. **提交发人话**。JSON 进对话流只是噪音，用户要能读懂、能复制、能改一个字重发。
 */

const STORAGE_PREFIX = 'sagent.form.'

type Saved = { values: FormValues; fingerprint: string; submitted: boolean }

function loadSaved(conversationId: string, id: string, fingerprint: string): Saved | null {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${conversationId}.${id}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Saved>
    /* 表变了就别恢复旧答案，否则会填到另一道题上 */
    if (parsed.fingerprint !== fingerprint || !parsed.values) return null
    return { values: parsed.values, fingerprint, submitted: parsed.submitted === true }
  } catch {
    return null
  }
}

function persist(conversationId: string, id: string, saved: Saved): void {
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${conversationId}.${id}`, JSON.stringify(saved))
  } catch {
    /* 隐私模式下写不进去就算了，不影响本次填写 */
  }
}

export function FormCard({ spec }: { spec: ArtifactSpec }) {
  const ctx = useArtifactContext()
  const parsed = useMemo(() => parseForm(spec.body), [spec.body])

  /**
   * 模板要先于字段校验：六爻这种模板的正文只写一句说明，字段由模板自己排，
   * 拿通用字段规则去校验它必然判「没有字段」。
   */
  const template = spec.template ?? (parsed.ok ? parsed.schema.template : undefined)
  const isLiuyao = template === 'liuyao'

  if (!parsed.ok && !isLiuyao) {
    return (
      <div className="cb cb-artifact cb-form-broken">
        <div className="cb-artifact-head">
          <span className="cb-artifact-title">{spec.title}</span>
          <span className="cb-artifact-kind">表单</span>
        </div>
        <div className="cb-form-error">{parsed.detail}，这张表用不了。可以直接用文字回答。</div>
        <details className="cb-form-raw">
          <summary>看原始配置</summary>
          <pre>{spec.body.slice(0, 1200)}</pre>
        </details>
      </div>
    )
  }

  const schema = parsed.ok ? parsed.schema : { fields: [], submit: '', note: '', warnings: [] }

  return (
    <div className="cb cb-artifact">
      <div className="cb-artifact-head">
        <span className="cb-artifact-title">{spec.title}</span>
        <span className="cb-artifact-kind">{isLiuyao ? '起卦' : '表单'}</span>
        <span className="cb-artifact-id">{spec.id}</span>
      </div>

      {isLiuyao ? <LiuyaoForm spec={spec} /> : <GenericForm spec={spec} schema={schema} />}

      {schema.warnings.length > 0 && (
        <div className="cb-artifact-warn">已修正：{schema.warnings.join('；')}</div>
      )}

      {ctx?.busy && <div className="cb-form-hint">上一轮还在跑，等它结束再提交</div>}
    </div>
  )
}

/* ── 通用字段 ── */

function GenericForm({ spec, schema }: { spec: ArtifactSpec; schema: FormSchema }) {
  const ctx = useArtifactContext()
  const fingerprint = useMemo(() => formFingerprint(schema), [schema])
  const [values, setValues] = useState<FormValues>(() =>
    loadSaved(ctx?.conversationId ?? '', spec.id, fingerprint)?.values ?? initialValues(schema))
  const [submitted, setSubmitted] = useState<boolean>(() =>
    loadSaved(ctx?.conversationId ?? '', spec.id, fingerprint)?.submitted === true)

  const missing = missingFields(schema, values)
  const ready = missing.length === 0

  /* 边填边存：填了一半刷新会全部丢失，这是表单最气人的失败方式 */
  useEffect(() => {
    if (submitted) return
    persist(ctx?.conversationId ?? '', spec.id, { values, fingerprint, submitted: false })
  }, [values, submitted, ctx?.conversationId, spec.id, fingerprint])

  const update = useCallback((key: string, value: unknown) => {
    setValues((current) => ({ ...current, [key]: value }))
  }, [])

  const submit = () => {
    if (!ready || submitted) return
    const text = describeAnswers(schema, values)
    if (!text) return
    setSubmitted(true)
    persist(ctx?.conversationId ?? '', spec.id, { values, fingerprint, submitted: true })
    ctx?.onSend?.(text)
  }

  if (submitted) {
    const text = describeAnswers(schema, values)
    return (
      <div className="cb-form-done">
        <div className="cb-form-done-head">已提交</div>
        <div className="cb-form-done-body">{text}</div>
        <div className="cb-form-done-note">想改就在对话里直接说，不必重填一遍。</div>
      </div>
    )
  }

  return (
    <div className="cb-form">
      {schema.note && <div className="cb-form-note">{schema.note}</div>}

      {schema.fields.map((field) => (
        <Field
          key={field.key}
          field={field}
          value={values[field.key]}
          onChange={(next) => update(field.key, next)}
        />
      ))}

      <div className="cb-form-foot">
        <button
          className="cb-form-submit"
          disabled={!ready || ctx?.busy === true}
          onClick={submit}
        >
          {schema.submit}
        </button>
        {!ready && <span className="cb-form-missing">还差：{missing.join('、')}</span>}
      </div>
    </div>
  )
}

function Field({ field, value, onChange }: {
  field: FormField
  value: unknown
  onChange: (next: unknown) => void
}) {
  return (
    <div className="cb-form-field">
      <div className="cb-form-label">
        {field.label}
        {!field.required && <span className="cb-form-optional">可选</span>}
      </div>
      {field.hint && <div className="cb-form-fieldhint">{field.hint}</div>}

      {(field.type === 'choice' || field.type === 'multi') && (
        <div className="cb-form-choices">
          {field.options.map((option) => {
            const picked = field.type === 'choice'
              ? value === option.value
              : Array.isArray(value) && value.includes(option.value)
            return (
              <button
                key={option.value}
                type="button"
                className={`cb-form-chip${picked ? ' on' : ''}`}
                aria-pressed={picked}
                onClick={() => {
                  if (field.type === 'choice') { onChange(option.value); return }
                  const current = Array.isArray(value) ? (value as string[]) : []
                  const next = current.includes(option.value)
                    ? current.filter((item) => item !== option.value)
                    : [...current, option.value]
                  onChange(next)
                }}
                title={option.hint}
              >
                {option.label}
              </button>
            )
          })}
        </div>
      )}

      {field.type === 'scale' && (
        <div className="cb-form-scale">
          <span className="cb-form-pole">{field.low}</span>
          <div className="cb-form-steps">
            {Array.from({ length: field.max - field.min + 1 }, (_, index) => {
              const step = field.min + index
              return (
                <button
                  key={step}
                  type="button"
                  className={`cb-form-step${value === step ? ' on' : ''}`}
                  aria-pressed={value === step}
                  onClick={() => onChange(step)}
                >
                  {step}
                </button>
              )
            })}
          </div>
          <span className="cb-form-pole">{field.high}</span>
        </div>
      )}

      {field.type === 'slider' && (
        <div className="cb-form-slider">
          <input
            type="range"
            min={field.min}
            max={field.max}
            step={field.step}
            value={Number(value ?? field.min)}
            onChange={(event) => onChange(Number(event.target.value))}
          />
          <output className="cb-form-readout">{String(value ?? field.min)}{field.unit}</output>
        </div>
      )}

      {field.type === 'text' && (
        field.multiline ? (
          <textarea
            className="cb-form-text"
            value={String(value ?? '')}
            maxLength={field.maxLength}
            placeholder={field.placeholder}
            rows={3}
            onChange={(event) => onChange(event.target.value)}
          />
        ) : (
          <input
            className="cb-form-text"
            type="text"
            value={String(value ?? '')}
            maxLength={field.maxLength}
            placeholder={field.placeholder}
            onChange={(event) => onChange(event.target.value)}
          />
        )
      )}

      {field.type === 'matrix' && (
        <div className="cb-form-matrix">
          {field.rows.map((row) => {
            const answers = (value && typeof value === 'object' ? value : {}) as Record<string, string>
            return (
              <div className="cb-form-mrow" key={row.value}>
                <span className="cb-form-mlabel">{row.label}</span>
                <div className="cb-form-mopts">
                  {field.columns.map((column: FormOption) => (
                    <button
                      key={column.value}
                      type="button"
                      className={`cb-form-chip sm${answers[row.value] === column.value ? ' on' : ''}`}
                      aria-pressed={answers[row.value] === column.value}
                      onClick={() => onChange({ ...answers, [row.value]: column.value })}
                    >
                      {column.label}
                    </button>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/* ── 六爻模板 ── */

function LiuyaoForm({ spec }: { spec: ArtifactSpec }) {
  const ctx = useArtifactContext()
  const conversationId = ctx?.conversationId ?? ''
  const blank = (): (Draw | null)[][] => Array.from({ length: 6 }, () => [null, null, null])

  const [slots, setSlots] = useState<(Draw | null)[][]>(() => {
    const saved = loadSaved(conversationId, spec.id, 'liuyao')
    const raw = saved?.values?.slots
    if (Array.isArray(raw) && raw.length === 6 && raw.every((row) => Array.isArray(row) && row.length === 3)) {
      return raw as (Draw | null)[][]
    }
    return blank()
  })
  const [submitted, setSubmitted] = useState<boolean>(() =>
    loadSaved(conversationId, spec.id, 'liuyao')?.submitted === true)

  /* 纯函数要的是「每爻已抛的若干枚」，未抛的槽位直接滤掉 */
  const reading: LiuyaoReading = useMemo(
    () => readLiuyao(slots.map((row) => row.filter((item): item is Draw => item === 2 || item === 3))),
    [slots],
  )
  const doneCount = reading.lines.filter(Boolean).length

  useEffect(() => {
    persist(conversationId, spec.id, { values: { slots }, fingerprint: 'liuyao', submitted })
  }, [slots, submitted, conversationId, spec.id])

  const tap = (row: number, slot: number, value: Draw) => {
    if (submitted) return
    setSlots((current) => {
      const next = current.map((item) => [...item])
      /* 同一个按钮再点一次就是撤销 —— 点错了不该只能整行重来 */
      next[row][slot] = next[row][slot] === value ? null : value
      return next
    })
  }

  const clearRow = (row: number) => {
    if (submitted) return
    setSlots((current) => current.map((item, index) => (index === row ? [null, null, null] : item)))
  }

  const submit = () => {
    if (!reading.complete || submitted) return
    setSubmitted(true)
    persist(conversationId, spec.id, { values: { slots }, fingerprint: 'liuyao', submitted: true })
    ctx?.onSend?.(reading.text)
  }

  if (submitted) {
    return (
      <div className="cb-form-done">
        <div className="cb-form-done-head">已起卦</div>
        <div className="cb-form-done-body">{reading.text}</div>
        <div className="cb-form-done-note">卦已成，想重起就再问一次。</div>
      </div>
    )
  }

  return (
    <div className="cb-form cb-liuyao">
      <div className="cb-form-note">每爻抛三枚铜钱，逐枚记下：背为阳（3）、字为阴（2）。三枚之和定这一爻：6 老阴、7 少阳、8 少阴、9 老阳。</div>

      <div className="cb-liuyao-grid">
        <div className="cb-liuyao-rows">
          {LINE_NAMES.map((name, row) => {
            const line = reading.lines[row]
            const filled = slots[row].filter(Boolean).length
            return (
              <div className="cb-liuyao-row" key={name}>
                <span className="cb-liuyao-name">{name}</span>
                <div className="cb-liuyao-dice">
                  {[0, 1, 2].map((slot) => {
                    const picked = slots[row][slot]
                    return (
                      <span className="cb-liuyao-slot" key={slot}>
                        <button
                          type="button"
                          className={`cb-lq${picked === 3 ? ' on' : ''}`}
                          aria-pressed={picked === 3}
                          onClick={() => tap(row, slot, 3)}
                          title="背（阳，计 3）"
                        >
                          背
                        </button>
                        <button
                          type="button"
                          className={`cb-lq${picked === 2 ? ' on' : ''}`}
                          aria-pressed={picked === 2}
                          onClick={() => tap(row, slot, 2)}
                          title="字（阴，计 2）"
                        >
                          字
                        </button>
                      </span>
                    )
                  })}
                </div>
                <span className={`cb-liuyao-value${line?.changing ? ' changing' : ''}`}>
                  {line ? `${line.value}${line.mark}` : filled ? `${filled}/3` : '—'}
                </span>
                {filled > 0 && (
                  <button className="cb-liuyao-clear" onClick={() => clearRow(row)} title="重抛这一爻">重来</button>
                )}
              </div>
            )
          })}
        </div>

        <div className="cb-liuyao-preview">
          <div className="cb-liuyao-title">卦象</div>
          <svg viewBox="0 0 132 108" className="cb-liuyao-art" role="img" aria-label={reading.complete ? `${reading.primary?.full} 卦象` : '尚未成卦'}>
            {displayLines(reading.lines).map((line, index) => {
              const y = 10 + index * 16
              if (!line) {
                return <line key={index} x1="16" y1={y} x2="104" y2={y} stroke="var(--muted-2)" strokeWidth="5" strokeDasharray="3 3" opacity=".75" />
              }
              return line.yang ? (
                <rect key={index} x="16" y={y - 3} width="88" height="6" rx="1" fill="var(--text)" />
              ) : (
                <g key={index}>
                  <rect x="16" y={y - 3} width="38" height="6" rx="1" fill="var(--text)" />
                  <rect x="66" y={y - 3} width="38" height="6" rx="1" fill="var(--text)" />
                </g>
              )
            })}
            {displayLines(reading.lines).map((line, index) => (
              line?.changing
                ? <text key={`m${index}`} x="110" y={14 + index * 16} textAnchor="middle" fontSize="10" fill="var(--accent)">{line.mark}</text>
                : null
            ))}
          </svg>

          {reading.complete ? (
            <div className="cb-liuyao-result">
              <div>
                <span className="cb-form-optional">本卦</span>
                <b>{reading.primary?.full}</b>
                <span className="cb-liuyao-tag">上{reading.primary?.upper.name}下{reading.primary?.lower.name}</span>
              </div>
              {reading.changed ? (
                <div>
                  <span className="cb-form-optional">之卦</span>
                  <b>{reading.changed.full}</b>
                  <span className="cb-liuyao-tag">{reading.changing.join('、')}</span>
                </div>
              ) : (
                <div className="cb-form-optional">六爻皆静</div>
              )}
            </div>
          ) : (
            <div className="cb-liuyao-progress">已抛 {doneCount}/6 爻</div>
          )}
        </div>
      </div>

      <div className="cb-form-foot">
        <button className="cb-form-submit" disabled={!reading.complete || ctx?.busy === true} onClick={submit}>
          起卦
        </button>
        {!reading.complete && <span className="cb-form-missing">六爻齐了才能起</span>}
      </div>
    </div>
  )
}
