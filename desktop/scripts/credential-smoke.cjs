const assert = require('node:assert/strict')
const { readFile } = require('node:fs/promises')
const { createHash } = require('node:crypto')
const { createServer } = require('node:http')
const { join } = require('node:path')

async function verifyDesktopCredentials(window, directory) {
  const dummy = 'dummy-key-for-desktop-smoke'
  const service = createServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${dummy}`) return response.writeHead(401).end()
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: 'credential accepted' } }] }))
  })
  await new Promise((resolve, reject) => { service.once('error', reject); service.listen(0, '127.0.0.1', resolve) })
  try {
    const endpoint = `http://127.0.0.1:${service.address().port}/v1`
    const result = await window.webContents.executeJavaScript(`(async () => {
      const settings = [...document.querySelectorAll('button')]
        .find((button) => button.textContent.startsWith('角色与 API') || button.getAttribute('aria-label') === '角色与 API 设置')
      settings.click()
      for (let attempt = 0; attempt < 30 && !document.querySelector('input[type=password]'); attempt++) {
        await new Promise((done) => setTimeout(done, 100))
      }
      const provider = { id: 'smoke', name: 'Smoke', url: ${JSON.stringify(endpoint)}, keyEnv: '', model: 'mock' }
      const send = async (path, input) => {
        const response = await fetch('/api/' + path, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
        })
        if (!response.ok) throw new Error('Credential test endpoint returned ' + response.status)
        return response.json()
      }
      const select = document.querySelector('select[aria-label="编辑 API"]')
      const fieldset = select.closest('fieldset')
      const buttons = [...fieldset.querySelectorAll('button')]
      buttons.find((button) => button.textContent.includes('新 API')).click()
      const field = (label) => [...fieldset.querySelectorAll('label')]
        .find((item) => item.textContent.trim() === label).querySelector('input')
      const set = (label, value) => {
        const input = field(label)
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      await new Promise((done) => setTimeout(done, 0))
      set('显示名称', provider.name)
      set('API 地址', provider.url)
      set('默认模型', provider.model)
      set('API Key', ${JSON.stringify(dummy)})
      await new Promise((done) => setTimeout(done, 0))
      buttons.find((button) => button.textContent === '保存 API').click()
      for (let attempt = 0; attempt < 50 && !select.selectedOptions[0]?.value; attempt++) {
        await new Promise((done) => setTimeout(done, 100))
      }
      provider.id = select.selectedOptions[0]?.value
      const saved = await send('credentials/status', { provider })
      const sameScope = await send('credentials/status', { provider })
      const differentScope = await send('credentials/status', { provider: { ...provider, url: provider.url + '/other' } })
      const answer = await send('complete', { provider, model: 'mock', messages: [{ role: 'user', content: 'test' }] })
      return {
        id: provider.id,
        input: Boolean(document.querySelector('input[type=password]')),
        saved, sameScope, differentScope, answer,
        leaked: JSON.stringify({ saved, sameScope }).includes(${JSON.stringify(dummy)}) || JSON.stringify(localStorage).includes(${JSON.stringify(dummy)}),
      }
    })()`)
    assert.ok(result.input)
    assert.deepEqual(result.saved, { available: true, saved: true })
    assert.deepEqual(result.sameScope, { available: true, saved: true })
    assert.deepEqual(result.differentScope, { available: true, saved: false })
    assert.deepEqual(result.answer, { text: 'credential accepted' })
    assert.equal(result.leaked, false)
    const hash = createHash('sha256').update(JSON.stringify([result.id, endpoint])).digest('hex')
    assert.equal((await readFile(join(directory, hash + '.bin'))).includes(dummy), false)
  } finally {
    service.closeAllConnections()
    await new Promise((done) => service.close(done))
  }
}

module.exports = { verifyDesktopCredentials }


