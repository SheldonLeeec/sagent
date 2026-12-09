/**
 * 系统工具实测：真的读剪贴板、真的截图、真的发 HTTP。
 * 不测「代码路径」，测「这台机器上到底能不能用」。
 */
import { createServer } from 'node:http'
import { toolRegistry } from '../server/tools/index.ts'

const ctx = {
  workspaceDir: process.cwd(),
  fullAccess: true,
  signal: AbortSignal.timeout(60_000),
}

const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name} — ${detail}`)
}

/* 剪贴板：写进去再读回来 */
const marker = `Sagent 剪贴板测试 ${Date.now()}`
const wrote = await toolRegistry.get('clipboard').run({ action: 'write', text: marker }, ctx)
check('剪贴板写入', wrote.ok, wrote.content.slice(0, 60))
const read = await toolRegistry.get('clipboard').run({ action: 'read' }, ctx)
check('剪贴板读回', read.ok && read.content.includes('Sagent'), read.content.slice(0, 60))

/* 截图 */
const shot = await toolRegistry.get('screenshot').run({ note: '测试截图' }, ctx)
check('截图', shot.ok && /\/api\/file\//.test(shot.content), shot.content.split('\n')[0])

/* HTTP：打本机健康检查 */
const http = await toolRegistry.get('http_request').run({ url: 'http://127.0.0.1:8787/api/health' }, ctx)
check('http_request', http.ok && http.content.includes('"ok":true'), http.content.split('\n')[0])

/* Webhook：起一个假接收端，断言真的收到了 JSON */
let received = null
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    received = { path: req.url, body }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"errcode":0}')
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const hook = await toolRegistry.get('send_webhook').run({
  url: `http://127.0.0.1:${port}/hook`, text: '部署完成', format: 'wecom',
}, ctx)
check('send_webhook', hook.ok && received?.body.includes('部署完成'), received?.body?.slice(0, 80) ?? '未收到')
server.close()

/* 邮件：没配 SMTP 时要给出可直接照做的配置示例，而不是一句「失败」 */
const mail = await toolRegistry.get('send_email').run({ to: 'a@b.com', subject: 'x', text: 'y' }, ctx)
check('send_email 未配置时给出指引', mail.ok === false && mail.content.includes('smtp'), mail.content.split('\n')[0].slice(0, 60))

/* 通知：发出去即可，不等它显示 */
const notify = await toolRegistry.get('notify').run({ title: 'Sagent', body: '系统工具自检完成' }, ctx)
check('notify', notify.ok, notify.content)

const failed = results.filter((item) => !item.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length ? 1 : 0)
