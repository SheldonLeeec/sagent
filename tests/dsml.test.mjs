/**
 * 被写成正文的工具调用：能不能还原成真调用。
 *
 * 用例取自真实的失败记录（%APPDATA%/Sagent/runLogs），不是编的字符串。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { hasDsmlMarkup, parseDsmlCalls, stripDsml } from '../server/dsml.ts'

const B = '｜'

test('真实失败记录：两个 read_file 调用能一字不差地还原', () => {
  const text = [
    '未开工是我的处理，不是遗漏。',
    '',
    `<${B}｜DSML｜${B} calls>`,
    `<${B}｜DSML｜${B} invoke name="read_file">`,
    `<${B}｜DSML｜${B} parameter name="path" string="true">liuyao/index.html</${B}｜DSML｜${B} parameter>`,
    `<${B}｜DSML｜${B} parameter name="offset" string="false">226</${B}｜DSML｜${B} parameter>`,
    `<${B}｜DSML｜${B} parameter name="limit" string="false">80</${B}｜DSML｜${B} parameter>`,
    `</${B}｜DSML｜${B} invoke>`,
    `<${B}｜DSML｜${B} invoke name="read_file">`,
    `<${B}｜DSML｜${B} parameter name="path" string="true">liuyao/test/ui-check.cjs</${B}｜DSML｜${B} parameter>`,
    `<${B}｜DSML｜${B} parameter name="limit" string="false">80</${B}｜DSML｜${B} parameter>`,
    `</${B}｜DSML｜${B} invoke>`,
    `</${B}｜DSML｜${B} calls>`,
  ].join('\n')

  const calls = parseDsmlCalls(text)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].name, 'read_file')
  assert.deepEqual(JSON.parse(calls[0].args), { path: 'liuyao/index.html', offset: 226, limit: 80 })
  assert.deepEqual(JSON.parse(calls[1].args), { path: 'liuyao/test/ui-check.cjs', limit: 80 })
  assert.equal(stripDsml(text), '未开工是我的处理，不是遗漏。\n\n')
})

test('ASCII 竖线与 DSML 写法同样能认', () => {
  const text = '<||DSML|| calls>\n<||DSML|| invoke name="list_dir">\n<||DSML|| parameter name="path" string="true">.</||DSML|| parameter>\n</||DSML|| invoke>\n</||DSML|| calls>'
  const calls = parseDsmlCalls(text)
  assert.equal(calls.length, 1)
  assert.deepEqual(JSON.parse(calls[0].args), { path: '.' })
})

test('截断的调用不执行：参数块没闭合就没有输出', () => {
  const text = `<${B}｜DSML｜${B} calls>\n<${B}｜DSML｜${B} invoke name="run_script">\n<${B}｜DSML｜${B} parameter name="code" string="true">import fs from 'fs'`
  assert.equal(hasDsmlMarkup(text), true)
  assert.equal(parseDsmlCalls(text).length, 0)
})

test('普通正文不会被误判：提到工具名、写小于号、代码块里的竖线都不算', () => {
  const prose = '你可以用 read_file 读文件；比较时写 a < b，或者 `a <= b`。代码里有 `<|` 也不算标记。'
  assert.equal(hasDsmlMarkup(prose), false)
  assert.equal(parseDsmlCalls(prose).length, 0)
  assert.equal(stripDsml(prose), prose)
})
