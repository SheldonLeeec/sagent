/**
 * 沙箱外壳的断言。
 *
 * 这里钉三件容易悄悄坏掉的事：
 * 1. 安全底线 —— 外壳的 CSP 一旦被放宽（connect-src 不是 none），产物就能发请求了；
 * 2. 主题 —— 变量没进 iframe，深色界面里就会出现一块白板；
 * 3. 命名空间 —— 缺 xmlns 的 SVG 作为独立文档渲染时就是一张破图，模型基本都不写。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { ARTIFACT_CSP, buildShell, prepareSvg, readTokens, sameTokens, tokenCss } from '../src/artifactShell.ts'

const tokens = { '--bg': '#17171a', '--text': '#e9e9ec', '--line': '#2a2a30' }

test('tokenCss：只收 -- 开头，跳过空值', () => {
  const css = tokenCss({ '--a': '1', 'b': '2', '--c': ' ', '--d': '4' })
  assert.equal(css, '--a:1;--d:4')
})

test('buildShell：doctype + CSP + 变量 + 正文 + 监听器都在', () => {
  const doc = buildShell({ body: '<div class="hero">你好</div>', tokens })
  assert.match(doc, /^<!doctype html>/)
  assert.match(doc, /Content-Security-Policy/)
  assert.match(doc, /--bg:#17171a/)
  assert.match(doc, /<div class="hero">你好<\/div>/)
  assert.match(doc, /event\.source !== window\.parent/)
})

test('CSP：connect-src 必须是 none（产物不能发网络请求）', () => {
  assert.match(ARTIFACT_CSP, /connect-src 'none'/)
  assert.match(ARTIFACT_CSP, /default-src 'none'/)
})

test('buildShell：底色显式给 --bg，且 body 撑满视口（否则窗格下半截是空的）', () => {
  const doc = buildShell({ body: '<p>x</p>', tokens })
  assert.match(doc, /html\{background:var\(--bg\)\}/)
  assert.match(doc, /body\{min-height:100vh;background:var\(--bg\)/)
})

test('buildShell：正文只出现一次，不会被 head 复制一遍', () => {
  const doc = buildShell({ body: '<span>唯一</span>', tokens })
  assert.equal(doc.split('<span>唯一</span>').length - 1, 1)
})

test('prepareSvg：补 xmlns 并插变量（缺 xmlns 时 <img> 会显示成破图）', () => {
  const out = prepareSvg('<svg viewBox="0 0 10 10"><circle r="1"/></svg>', tokens)
  assert.match(out, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 10 10">/)
  assert.match(out, /<style>:root\{--bg:#17171a/)
  assert.ok(out.endsWith('</svg>'))
})

test('prepareSvg：已有 xmlns 就不重复加', () => {
  const out = prepareSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>', {})
  assert.equal(out.split('xmlns=').length - 1, 1)
})

test('prepareSvg：不是 SVG 就原样返回', () => {
  const html = '<div>不是 svg</div>'
  assert.equal(prepareSvg(html, tokens), html)
})

test('prepareSvg：没有变量时只补 xmlns，不塞空 style', () => {
  const out = prepareSvg('<svg viewBox="0 0 1 1"></svg>', {})
  assert.match(out, /xmlns=/)
  assert.doesNotMatch(out, /<style>/)
})

test('sameTokens：值相同即等价，挡掉无谓重渲染', () => {
  assert.equal(sameTokens({ '--a': '1' }, { '--a': '1' }), true)
  assert.equal(sameTokens({ '--a': '1' }, { '--a': '2' }), false)
  assert.equal(sameTokens({ '--a': '1' }, { '--a': '1', '--b': '2' }), false)
})

test('readTokens：非浏览器环境返回空表，不炸', () => {
  assert.deepEqual(readTokens(), {})
})
