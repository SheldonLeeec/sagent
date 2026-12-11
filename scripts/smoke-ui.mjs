/**
 * 真浏览器冒烟：开一个无头 Chrome，打开页面，断言渲染结果，顺手截图。
 *
 * 为什么不用 Playwright / Puppeteer：它们各自带一份浏览器，装起来几百兆；
 * 而这件事只需要「导航 + 求值 + 截图」三个能力，CDP 本身就是 HTTP + WebSocket，
 * 用 Node 自带的 WebSocket 直连即可，零依赖。
 *
 * 用法：
 *   node scripts/smoke-ui.mjs                 # 跑默认用例（需要先起前端 + 服务端）
 *   node scripts/smoke-ui.mjs --keep          # 保留截图
 *   node scripts/smoke-ui.mjs --url=http://localhost:5179
 *
 * 前置：`npm run dev:server` 与 `npx vite --port 5179` 都得在跑。
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const hit = args.find((item) => item.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}
const keep = args.includes('--keep')
const workflowOnly = args.includes('--workflow')
const baseUrl = flag('url', 'http://localhost:5179')
const PORT = 9333

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
]

function findBrowser() {
  const hit = CHROME_CANDIDATES.find((path) => existsSync(path))
  if (!hit) throw new Error('找不到 Chrome/Edge：装一个，或用 --url 指向已经跑着的调试端口')
  return hit
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** CDP 的最小封装：发一条命令、等它的 id 回来 */
class Cdp {
  constructor(socket) {
    this.socket = socket
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    socket.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      /* 没有 id 的是事件（异常、控制台日志），分发给订阅者 */
      if (typeof message.id !== 'number') {
        const handler = this.listeners.get(message.method)
        if (handler) handler(message.params)
        return
      }
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(message.error.message ?? 'CDP 调用失败'))
      else pending.resolve(message.result)
    })
  }

  on(method, handler) {
    this.listeners.set(method, handler)
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP 超时：${method}`))
      }, 30_000)
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      this.socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }
}

async function waitForDevtools(deadlineMs = 20_000) {
  const started = Date.now()
  while (Date.now() - started < deadlineMs) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`)
      if (response.ok) return await response.json()
    } catch {
      /* 还没起来 */
    }
    await sleep(300)
  }
  throw new Error('Chrome 的调试端口没起来')
}

async function main() {
  const browserPath = findBrowser()
  const profile = await mkdtemp(join(tmpdir(), 'sagent-smoke-'))
  const shotDir = join(process.cwd(), '.data', 'smoke')
  mkdirSync(shotDir, { recursive: true })

  const child = spawn(browserPath, [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--window-size=1400,900',
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true })

  let socket
  const results = []

  const check = (name, ok, detail = '') => {
    results.push({ name, ok, detail })
    console.log(`${ok ? '  ok' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  }

  try {
    const version = await waitForDevtools()
    console.log(`[smoke] ${version.Browser}`)

    const target = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: 'PUT' }).then((r) => r.json())
    socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve)
      socket.addEventListener('error', () => reject(new Error('连不上 CDP WebSocket')))
    })

    const cdp = new Cdp(socket)
    /* 真的把页面里的异常接住 —— 之前那版查的是 window.__smokeErrors，
       而那个变量从来没被赋值过，这一项等于永远通过 */
    const pageErrors = []
    cdp.on('Runtime.exceptionThrown', (params) => {
      const detail = params?.exceptionDetails
      pageErrors.push(detail?.exception?.description ?? detail?.text ?? '未知异常')
    })
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params?.type !== 'error') return
      pageErrors.push((params.args ?? []).map((item) => item.value ?? item.description ?? '').join(' '))
    })

    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')

    if (workflowOnly) {
      await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
        const meeting = { id: 'm-smoke', kind: 'meeting', title: '会议结论', text: '使用最小方案', meeting: { id: 'mtg-smoke', topic: '工作流验收' } }
        if (!localStorage.getItem('sagent-workspaces')) {
          localStorage.setItem('sagent-workspaces', JSON.stringify([{ id: 'ws-main', name: '冒烟', directory: '', fullAccess: false, conversations: [{ id: 'c1', title: '工作流验收', entries: [meeting] }] }]))
        }
        window.workflowRequests = []
        const gate = { id: 'gate-smoke', taskId: 'b@1', text: '请确认最小方案' }
        const revisionGate = { id: 'revision-smoke', taskId: 'b@1', text: '整体复核仍有缺口', revision: true }
        const success = { type: 'success', result: { summary: '工作流交付已完成' } }
        const readRun = () => JSON.parse(localStorage.getItem('smoke-workflow') || 'null')
        const original = window.fetch.bind(window)
        window.fetch = (url, options) => {
          const path = new URL(String(url), location.href).pathname
          if (path.startsWith('/api/')) {
            window.workflowRequests.push({ path, method: options?.method ?? 'GET', body: options?.body })
            const json = (value) => Promise.resolve(Response.json(value))
            if (path === '/api/providers') return json({ providers: [] })
            if (path === '/api/state') return json({ workspaces: JSON.parse(localStorage.getItem('sagent-workspaces')) })
            if (path === '/api/workflows/roles' && options?.method === 'POST') {
              return json({ roles: [{ name: '兼容性复核员', prompt: '只依据产物验证兼容性。', scope: '沿用原有权限。' }] })
            }
            if (path.includes('mtg-smoke')) return json({ plan: {
              goal: '使用最小方案', rounds: 1, startId: 'a',
              blocks: [{ id: 'a', kind: 'input', label: '需求' }, { id: 'b', kind: 'agent', label: '兼容核对', parentId: 'a', roleId: 'gap-compat' }, { id: 'z', kind: 'output', label: '交付' }],
              edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'z' }],
              roleGaps: [{ id: 'gap-compat', group: '兼容性复核员', why: '独立核对旧数据' }],
            } })
            if (path === '/api/workflows' && options?.method === 'POST') {
              const request = JSON.parse(options.body)
              localStorage.setItem('smoke-workflow', JSON.stringify({ runId: request.runId, source: request.source, status: 'waiting_input' }))
              return json({ runId: request.runId })
            }
            if (path.endsWith('/decide')) {
              const run = readRun()
              const revised = JSON.parse(options.body).gateId === revisionGate.id
              localStorage.setItem('smoke-workflow', JSON.stringify({ ...run, status: revised ? 'done' : 'waiting_input', revision: !revised }))
              return json({ runId: run.runId, status: revised ? 'done' : 'waiting_input' })
            }
            if (path.endsWith('/checkpoint')) {
              const run = readRun()
              if (!run) return Promise.resolve(Response.json({}, { status: 404 }))
              return json({ ...run, activeRunId: run.runId, workspaceId: 'ws-main', done: 1,
                gate: run.status === 'waiting_input' ? (run.revision ? revisionGate : gate) : undefined,
                terminal: run.status === 'done' ? success : { type: 'interrupt', interrupts: [run.revision ? revisionGate : gate] },
                revisionProposal: run.revision ? { blocks: [{ id: 'revision-1-1', label: '补做旧版兼容验收', instruction: '核对旧数据' }], edges: [], reopen: [] } : undefined,
                artifacts: run.status === 'done' ? [{ id: 'demo', taskId: 'b@1', kind: 'doc', hash: 'abcd0123' }] : [] })
            }
            if (path.endsWith('/artifacts/demo')) return json({ content: '这是本次核验的产物快照' })
            if (path.endsWith('/events')) {
              const runId = path.split('/')[3]
              return Promise.resolve(new Response('data: ' + JSON.stringify({ kind: 'run', event: { type: 'run.finished', seq: 1, ts: Date.now(), runId, outcome: { type: 'interrupt', interrupts: [gate] } } }) + '\\n\\n'))
            }
            return json({})
          }
          return original(url, options)
        }
      })()` })
    }

    /* 1. 打开页面 */
    await cdp.send('Page.navigate', { url: baseUrl })
    await sleep(3500)

    const evaluate = async (expression) => {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text ?? '页面里抛错了')
      }
      return result.result?.value
    }

    const title = await evaluate('document.title')
    check('页面能打开', Boolean(title), title || '(空标题)')

    if (workflowOnly) {
      const click = (label) => evaluate(`(() => {
        const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === ${JSON.stringify(label)})
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`)
      check('原对话询问是否搭建', await evaluate('document.body.innerText.includes("需要按这个方案搭建工作流吗")'),
        (await evaluate('document.body.innerText.slice(0, 180)')) || pageErrors[0])
      check('搭建前未请求规划', await evaluate('!workflowRequests.some((item) => item.path.includes("mtg-smoke"))'))
      check('确认搭建入口可用', await click('确认搭建工作流'))
      await sleep(450)
      check('草案显示直属派发关系', await evaluate('document.querySelector(".flow-shell")?.innerText.includes("归 需求 验收")'))
      check('搭建后未启动', await evaluate('!workflowRequests.some((item) => item.path === "/api/workflows")'))
      await cdp.send('Page.reload')
      await sleep(1800)
      await click('工作流')
      await sleep(300)
      check('草案刷新后保留', await evaluate('document.querySelector(".flow-shell")?.innerText.includes("使用最小方案")'))
      check('缺角尚未自动创建', await evaluate('!workflowRequests.some((item) => item.path === "/api/workflows/roles")'))
      check('可审阅缺角说明', await click('审阅并创建角色'))
      check('确认后才生成提示词', await click('生成提示词并加入草案'))
      await sleep(350)
      check('已把批准的角色加入草案', await evaluate('document.querySelector(".flow-shell")?.innerText.includes("兼容性复核员")'))
      check('有独立的执行确认', await click('确认执行'))
      await sleep(350)
      check('确认后仅启动一次，且使用审阅的草案', await evaluate(`(() => {
        const starts = workflowRequests.filter((item) => item.path === '/api/workflows')
        return starts.length === 1 && JSON.parse(starts[0].body).blocks[1].parentId === 'a'
          && JSON.parse(starts[0].body).blocks[1].roleId !== 'gap-compat'
      })()`))
      check('运行后显示人工关卡', await evaluate('document.body.innerText.includes("请确认最小方案")'))
      await cdp.send('Page.reload')
      await sleep(1300)
      await click('工作流')
      await sleep(240)
      check('刷新后仍可提交同一关卡', await click('批准并继续'))
      await sleep(350)
      check('批准决策发送一次', await evaluate('workflowRequests.filter((item) => item.path.endsWith("/decide")).length === 1'))
      check('补派任务先展示给用户', await evaluate('document.body.innerText.includes("补做旧版兼容验收")'))
      check('确认修订后才继续补派', await click('确认补派'))
      await sleep(350)
      check('补派使用独立的第二次决策', await evaluate('workflowRequests.filter((item) => item.path.endsWith("/decide")).length === 2'))
      await evaluate('document.querySelector(".flow-shell details").open = true')
      check('可打开版本化产物', await click('b@1 · doc · abcd0123'))
      await sleep(200)
      check('查看到实际快照内容', await evaluate('document.body.innerText.includes("这是本次核验的产物快照")'))
      await click('对话')
      check('原对话出现最终交付', await evaluate('document.body.innerText.includes("工作流交付已完成")'))
      if (results.some((result) => !result.ok)) throw new Error('工作流浏览器冒烟存在失败项')
      return
    }

    /* 2. 侧栏与输入区都在 */
    const shell = await evaluate(`(() => {
      const composer = document.querySelector('textarea')
      const sidebar = document.querySelector('aside, .rail, [class*="rail"]')
      return { composer: Boolean(composer), sidebar: Boolean(sidebar) }
    })()`)
    check('输入框存在', shell.composer)
    check('侧栏存在', shell.sidebar)

    /* 深度开关是 G1 的界面入口：默认「深度」，切一下应该变「快速」 */
    const depthLabel = await evaluate('(() => { const node = [...document.querySelectorAll(".composer-bar .chip")].find((item) => /深度|快速/.test(item.textContent || "")); return node ? node.textContent.trim() : "" })()')
    check('输入区有深度开关', depthLabel.length > 0, depthLabel)

    /* 3. 会话里已有的消息渲染出来了（有 .msg 或 .assistant 之类的容器） */
    const messages = await evaluate('document.querySelectorAll("[class*=\\"msg\\"], article, .assistant-body").length')
    check('消息区有内容', messages > 0, `${messages} 个节点`)

    /* 4. 打开设置 → 连接器，确认新面板在 */
    const clickByText = (text) => evaluate(`(() => {
      const nodes = [...document.querySelectorAll('button, a')]
      const hit = nodes.find((node) => (node.textContent || '').trim().includes(${JSON.stringify(text)}))
      if (!hit) return false
      hit.click()
      return true
    })()`)

    const openedSettings = await clickByText('设置')
    await sleep(600)
    const onSettings = await evaluate('document.body.innerText.includes("账户与工作区") || document.body.innerText.includes("连接器")')
    check('能打开设置页', openedSettings && onSettings)

    if (onSettings) {
      /* 设置页的导航要按精确文本点：页面别处也有「技能」「连接器」这类词 */
      const clickInSettings = (text) => evaluate(`(() => {
        const nodes = [...document.querySelectorAll('.settings-nav button')]
        const hit = nodes.find((node) => (node.textContent || '').trim() === ${JSON.stringify(text)})
        if (!hit) return false
        hit.click()
        return true
      })()`)

      const openedSkills = await clickInSettings('技能')
      await sleep(700)
      const skillsPane = await evaluate('document.body.innerText.includes("同类步骤做过两遍之后")')
      check('技能面板渲染', openedSkills && skillsPane)

      const openedMemory = await clickInSettings('记忆')
      await sleep(700)
      const memoryPane = await evaluate('document.body.innerText.includes("记一条") && document.body.innerText.includes("长期偏好")')
      check('记忆面板可手动新增', openedMemory && memoryPane)

      const openedConnectors = await clickByText('连接器')
      await sleep(700)
      const hasPanel = await evaluate('document.body.innerText.includes("MCP 服务器")')
      check('连接器面板渲染', openedConnectors && hasPanel)
    }

    /* 5. 刷新之后还能用（会话是从本地存储恢复的） */
    await cdp.send('Page.reload')
    await sleep(3000)
    const afterReload = await evaluate(`(() => {
      const composer = document.querySelector('textarea')
      return {
        composer: Boolean(composer),
        /* 卡在「正在运行」是最常见的刷新后遗症：本地记着 running，但服务端早跑完了。
           只看 DOM 状态，不要搜正文 —— 对话内容里本来就可能出现「运行中」这几个字。 */
        stuck: Boolean(document.querySelector('.entry.running')),
      }
    })()`)
    check('刷新后仍可用', afterReload.composer)
    check('刷新后没有卡在运行中', !afterReload.stuck)

    /* 5.5 新建工作区：目录必须能点选，不能再逼用户手打路径 */
    await clickByText('新建工作区')
    await sleep(400)
    check('新建工作区弹窗打开', await evaluate(`Boolean(document.querySelector('.ws-modal'))`))

    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('.ws-modal button')].find((item) => item.textContent.includes('浏览'))
      btn?.click()
      return Boolean(btn)
    })()`)
    await sleep(900)
    const folderRows = await evaluate(`document.querySelectorAll('.fp-row').length`)
    check('文件夹选择器列出磁盘', folderRows > 0, `${folderRows} 项`)

    /* 进第一层（盘符），再确认「选择这个文件夹」把路径回填到输入框 */
    await evaluate(`document.querySelector('.fp-row')?.click()`)
    await sleep(800)
    const inside = await evaluate(`document.querySelector('.fp-path span')?.textContent ?? ''`)
    check('能进到磁盘里', /:\\\s*$|^\/$/.test(inside.trim()), inside)

    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('.fp-actions button')].find((item) => item.textContent.includes('选择这个文件夹'))
      btn?.click()
      return Boolean(btn)
    })()`)
    await sleep(400)
    const dirValue = await evaluate(`document.querySelector('.ws-dir-row input')?.value ?? ''`)
    check('选完回填到目录输入框', dirValue.length > 2, dirValue)

    /* 关掉弹窗，不影响后面的截图 */
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('.ws-modal button')].find((item) => item.textContent.includes('取消'))
      btn?.click()
      return true
    })()`)
    await sleep(300)

    /* 6. 截图存档：出问题时有东西可看 */
    await sleep(400)
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' })
    const shotPath = join(shotDir, `smoke-${Date.now()}.png`)
    writeFileSync(shotPath, Buffer.from(shot.data, 'base64'))
    console.log(`[smoke] 截图：${shotPath}`)

    /* 7. 控制台不能有未捕获错误 */
    check('页面没有未捕获异常', !pageErrors.length, pageErrors.slice(0, 2).join(' | '))
  } finally {
    try { socket?.close() } catch { /* 已经关了 */ }
    child.kill()
    if (!keep) {
      await sleep(400)
      rmSync(profile, { recursive: true, force: true })
    }
  }

  const failed = results.filter((item) => !item.ok)
  console.log(`\n[smoke] ${results.length - failed.length}/${results.length} 通过`)
  if (failed.length) {
    console.log('失败项：')
    for (const item of failed) console.log(` - ${item.name}${item.detail ? `（${item.detail}）` : ''}`)
    process.exit(1)
  }
}

main().catch((error) => {
  console.error('[smoke] 失败：', error instanceof Error ? error.message : error)
  process.exit(1)
})
