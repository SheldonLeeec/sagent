import test from 'node:test'
import assert from 'node:assert/strict'
import { describeAnswers, initialValues, missingFields, parseForm, formFingerprint } from '../src/artifactForm.ts'

const JSON_BODY = JSON.stringify({
  fields: [
    { key: 'style', type: 'choice', label: '风格', options: ['极简', '丰富'] },
    { key: 'scope', type: 'multi', label: '包含哪些章节', options: ['封面', '正文', '附录'] },
    { key: 'fit', type: 'scale', label: '把握', min: 1, max: 5, low: '没底', high: '很稳' },
    { key: 'budget', type: 'slider', label: '预算', min: 0, max: 5000, step: 100, unit: '元' },
    { key: 'note', type: 'text', label: '补充', maxLength: 200 },
  ],
  submit: '按这个来',
  note: '选完我直接开始',
})

test('字段类型全认，顺序保留', () => {
  const result = parseForm(JSON_BODY)
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.deepEqual(result.schema.fields.map((f) => f.type), ['choice', 'multi', 'scale', 'slider', 'text'])
  assert.equal(result.schema.submit, '按这个来')
  assert.equal(result.schema.note, '选完我直接开始')
})

test('options 写字符串数组也能用（模型最常这么写）', () => {
  const result = parseForm(JSON.stringify({ fields: [{ key: 'a', type: 'choice', label: 'A', options: ['是', '否'] }] }))
  assert.equal(result.ok, true)
  if (!result.ok) return
  const field = result.schema.fields[0]
  assert.equal(field.type, 'choice')
  if (field.type !== 'choice') return
  assert.deepEqual(field.options, [{ value: '是', label: '是' }, { value: '否', label: '否' }])
})

test('对象形式的 options 保留 value 与 hint', () => {
  const result = parseForm(JSON.stringify({
    fields: [{ key: 'a', type: 'choice', label: 'A', options: [{ value: 'min', label: '极简', hint: '留白多' }] }],
  }))
  assert.equal(result.ok, true)
  if (!result.ok) return
  const field = result.schema.fields[0]
  if (field.type !== 'choice') return assert.fail('类型不对')
  assert.equal(field.options[0].value, 'min')
  assert.equal(field.options[0].hint, '留白多')
})

test('正文被 ``` 包住也能解析（模型的手癖）', () => {
  const wrapped = '```json\n' + JSON_BODY + '\n```'
  assert.equal(parseForm(wrapped).ok, true)
})

test('JSON 前后有多余的话，只取第一个完整花括号块', () => {
  const noisy = '配置如下：' + JSON_BODY + '\n以上。'
  const result = parseForm(noisy)
  assert.equal(result.ok, true)
})

test('缺 key 的字段被丢弃，其余照常', () => {
  const result = parseForm(JSON.stringify({
    fields: [
      { type: 'choice', label: '没有 key', options: ['a'] },
      { key: 'ok', type: 'text', label: '有 key' },
    ],
  }))
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.schema.fields.length, 1)
  assert.equal(result.schema.fields[0].key, 'ok')
  assert.equal(result.schema.warnings.length, 1)
})

test('字段全坏就判失败，不给出空表', () => {
  const result = parseForm(JSON.stringify({ fields: [{ type: 'choice', label: '无 key 无选项' }] }))
  assert.equal(result.ok, false)
})

test('没有 fields 也没 items 判失败', () => {
  assert.equal(parseForm(JSON.stringify({ submit: 'go' })).ok, false)
})

test('JSON 不合法判失败，并说明原因', () => {
  const result = parseForm('{"fields":[{')
  assert.equal(result.ok, false)
  if (result.ok) return
  assert.match(result.detail, /JSON/)
})

test('required 缺省为 true（模型不答的那题通常是白问）', () => {
  const result = parseForm(JSON.stringify({ fields: [{ key: 'a', type: 'choice', label: 'A', options: ['x'] }] }))
  if (!result.ok) return assert.fail('应解析成功')
  assert.equal(result.schema.fields[0].required, true)
})

test('required:false 可显式关掉', () => {
  const result = parseForm(JSON.stringify({ fields: [{ key: 'a', type: 'text', label: 'A', required: false }] }))
  if (!result.ok) return assert.fail('应解析成功')
  assert.equal(result.schema.fields[0].required, false)
})

test('scale 的 min/max 会归一，两端语义必须成对出现', () => {
  const result = parseForm(JSON.stringify({ fields: [{ key: 's', type: 'scale', label: 'S', min: 5, max: 1 }] }))
  if (!result.ok) return assert.fail('应解析成功')
  const field = result.schema.fields[0]
  if (field.type !== 'scale') return assert.fail('类型不对')
  assert.equal(field.min, 1)
  assert.equal(field.max, 5)
  assert.equal(field.low, '1')
  assert.equal(field.high, '5')
})

test('slider 的默认值夹在区间内', () => {
  const result = parseForm(JSON.stringify({ fields: [{ key: 'v', type: 'slider', label: 'V', min: 0, max: 10, default: 99 }] }))
  if (!result.ok) return assert.fail('应解析成功')
  const field = result.schema.fields[0]
  if (field.type !== 'slider') return assert.fail('类型不对')
  assert.equal(field.value, 10)
})

test('matrix 的行列都要能读，已选的保留', () => {
  const result = parseForm(JSON.stringify({
    fields: [{
      key: 'pri',
      type: 'matrix',
      label: '优先级',
      rows: ['首页', '列表'],
      columns: ['高', '低'],
      default: { 首页: '高' },
    }],
  }))
  if (!result.ok) return assert.fail('应解析成功')
  const field = result.schema.fields[0]
  if (field.type !== 'matrix') return assert.fail('类型不对')
  assert.equal(field.rows.length, 2)
  assert.equal(field.columns.length, 2)
  assert.deepEqual(field.value, { 首页: '高' })
})

test('key 撞了会自动改名，避免取值互相覆盖', () => {
  const result = parseForm(JSON.stringify({
    fields: [
      { key: 'a', type: 'text', label: '一' },
      { key: 'a', type: 'text', label: '二' },
    ],
  }))
  if (!result.ok) return assert.fail('应解析成功')
  assert.deepEqual(result.schema.fields.map((f) => f.key), ['a', 'a-2'])
})

/* ── 取值与提交 ── */

const schema = (() => {
  const result = parseForm(JSON_BODY)
  if (!result.ok) throw new Error('fixture 坏了')
  return result.schema
})()

test('默认值表覆盖每个字段，且是深拷贝', () => {
  const values = initialValues(schema)
  assert.equal(Object.keys(values).length, 5)
  assert.deepEqual(values.scope, [])
  const again = initialValues(schema)
  values.scope.push('封面')
  assert.deepEqual(again.scope, [], '两次取值不能共享同一个数组')
})

test('必填缺失会逐项点名', () => {
  const missing = missingFields(schema, initialValues(schema))
  assert.ok(missing.includes('风格'))
  assert.ok(missing.includes('包含哪些章节'))
  assert.ok(!missing.includes('预算'), '有默认值的不算缺')
})

test('填齐之后不再有缺失', () => {
  const values = initialValues(schema)
  values.style = '极简'
  values.scope = ['封面']
  values.note = '想要深色'
  assert.deepEqual(missingFields(schema, values), [])
})

test('multi 少于 min 仍算缺', () => {
  const parsed = parseForm(JSON.stringify({
    fields: [{ key: 'm', type: 'multi', label: 'M', options: ['a', 'b'], min: 2 }],
  }))
  if (!parsed.ok) return assert.fail('应解析成功')
  const values = initialValues(parsed.schema)
  assert.equal(missingFields(parsed.schema, values).length, 1)
  values.m = ['a']
  assert.equal(missingFields(parsed.schema, values).length, 1)
  values.m = ['a', 'b']
  assert.equal(missingFields(parsed.schema, values).length, 0)
})

test('提交文本是人话，不是 JSON', () => {
  const values = initialValues(schema)
  values.style = '极简'
  values.scope = ['封面', '正文']
  values.fit = 4
  values.budget = 1200
  values.note = '想要深色'
  const text = describeAnswers(schema, values)

  assert.match(text, /^已选 —— /)
  assert.match(text, /风格：极简/)
  assert.match(text, /包含哪些章节：封面、正文/)
  assert.match(text, /把握：4\/5/)
  assert.doesNotMatch(text, /没底|很稳/, '两端语义留在界面上，不进消息')
  assert.match(text, /预算：1200元/)
  assert.match(text, /补充：想要深色/)
  assert.doesNotMatch(text, /[{}"]/, '不能把 JSON 塞进对话')
})

test('没填的可选字段不出现在提交文本里', () => {
  const values = initialValues(schema)
  values.style = '丰富'
  values.scope = ['附录']
  const text = describeAnswers(schema, values)
  assert.doesNotMatch(text, /补充/)
})

test('指纹能区分不同的表（表变了就别恢复旧答案）', () => {
  const other = parseForm(JSON.stringify({ fields: [{ key: 'style', type: 'text', label: '风格' }] }))
  if (!other.ok) return assert.fail('应解析成功')
  assert.notEqual(formFingerprint(schema), formFingerprint(other.schema))
})
