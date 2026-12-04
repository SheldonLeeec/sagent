const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { readFile } = require('node:fs/promises')
const { join } = require('node:path')

async function verifyPackagedWorkflow(window, workspace) {
  const update = await window.webContents.executeJavaScript('window.sagentDesktop.update.state()')
  assert.ok(update && typeof update.current === 'string' && update.current.length > 0, '安装版读不到自身版本')
  assert.equal(update.status, 'idle', '安装版启动时的更新状态异常')
  assert.match(update.feed, /^https?:\/\//, '安装版没有可用的更新源')

  const artifact = join(workspace, 'installer-smoke.md')
  const body = '# Installer smoke\n\nOpenCode wrote this file.\n'
  let observedWrite = false
  const mock = createServer(async (request, response) => {
    let raw = ''
    for await (const chunk of request) raw += chunk
    const call = JSON.parse(raw)
    const messages = call.messages.map((message) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content))
    const context = messages.join('\n')
    const reply = context.includes('字段 summary') ? '{"summary":"证据足够","resolved":true,"nextAgenda":""}'
      : context.includes('check_gate') ? '{"passed":true,"report":"安装版交付通过"}' : '测试交付说明'
    const completion = { id: 'installer-smoke', created: 1, model: 'installer-smoke' }
    const usage = { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 }
    if (!call.stream) {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({
        ...completion, object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage,
      }))
      return
    }
    const canWrite = call.tools?.some((tool) => tool.function?.name === 'write')
    const doWrite = canWrite && !observedWrite
    observedWrite ||= doWrite
    const delta = doWrite
      ? { role: 'assistant', tool_calls: [{ index: 0, id: 'installer_write', type: 'function',
        function: { name: 'write', arguments: JSON.stringify({ filePath: artifact, content: body }) } }] }
      : { role: 'assistant', content: '文件工具步骤结束。' }
    response.setHeader('Content-Type', 'text/event-stream')
    const send = (value, finish, extra = {}) => response.write('data: ' + JSON.stringify({
      ...completion, object: 'chat.completion.chunk', choices: [{ index: 0, delta: value, finish_reason: finish }], ...extra,
    }) + '\n\n')
    send(delta, null)
    send({}, doWrite ? 'tool_calls' : 'stop', { usage })
    response.end('data: [DONE]\n\n')
  })
  await new Promise((resolve, reject) => { mock.once('error', reject); mock.listen(0, '127.0.0.1', resolve) })
  try {
    const provider = { id: 'installer', name: 'Installer smoke', url: `http://127.0.0.1:${mock.address().port}/v1`, keyEnv: '', model: 'installer-smoke' }
    const host = { id: 'host', name: '主持人', personality: '直接', abilities: '议程和小结', provider: provider.id, model: '' }
    const worker = { ...host, id: 'worker', name: '执行员' }
    const node = (id, phase, kind, role, tools = false, instruction = '') => ({
      id, position: { x: 0, y: 0 }, data: { label: id, phase, kind, role, tools, instruction },
    })
    const input = {
      mode: 'flow', topic: '通过 OpenCode 将指定内容写入安装验收文件',
      host, participants: [worker], roles: [host, worker], providers: [provider], rounds: 1, directory: workspace,
      skills: [], fullAccess: true,
      graph: {
        nodes: [node('meeting', 'before', 'meeting', host.id), node('work', 'each', 'work', worker.id, true),
          node('review', 'each', 'review', host.id, false, 'check_gate'), node('final', 'after', 'final', host.id, false, 'check_gate')],
        edges: [['meeting', 'work'], ['work', 'review'], ['review', 'final']]
          .map(([source, target]) => ({ id: source + '-' + target, source, target })),
      },
    }
    const result = await window.webContents.executeJavaScript(`(async () => {
      const post = async (action, input) => {
        const response = await fetch('/api/runs/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })
        const data = await response.json()
        if (!response.ok) throw new Error(data.error)
        return data
      }
      const id = crypto.randomUUID()
      await post('start', { id, run: ${JSON.stringify(input)} })
      for (let index = 0; index < 120; index++) {
        const result = await post('status', { id })
        if (result.status !== 'running') return result
        await new Promise((done) => setTimeout(done, 500))
      }
      throw new Error('安装版工作流验收超时')
    })()`)
    assert.equal(result.status, 'completed', result.entries.at(-1)?.text)
    assert.ok(result.entries.some((entry) => entry.title.includes('会议纪要')))
    assert.ok(result.entries.some((entry) => entry.title.includes('工具记录')))
    assert.equal(await readFile(artifact, 'utf8'), body)
  } finally {
    mock.closeAllConnections()
    await new Promise((done) => mock.close(done))
  }
}

module.exports = { verifyPackagedWorkflow }
