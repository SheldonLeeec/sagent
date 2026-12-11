const { app, BrowserWindow, Menu, Tray, nativeImage, shell, dialog, Notification, ipcMain } = require('electron')
const { spawn } = require('node:child_process')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const { readFile } = require('node:fs/promises')
const { checkForUpdate, downloadUpdate } = require('./updater.cjs')

/**
 * 桌面壳：Electron 只做三件事 —— 拉起本地服务、开一个窗口、退出时收干净。
 *
 * 后端还是原来那套（Node + SQLite），用 Electron 自带的 Node 运行编译后的 JS：
 * ELECTRON_RUN_AS_NODE=1 + process.execPath。这样不用额外装 Node，
 * 也不会出现「用户机器上没有 node」这种分发问题。
 *
 * 数据放在 app.getPath('userData')，不跟安装目录混在一起，升级不会丢。
 */

/* Windows 上不设这个，通知会显示成 electron 或干脆不弹 */
app.setAppUserModelId('com.sagent.desktop')

let server = null
let win = null
let tray = null
let quitting = false

const ENTRY = () => app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'build', 'server', 'index.js')
  : path.join(__dirname, '..', 'build', 'server', 'index.js')

function probePort(port) {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', () => resolve(0))
    probe.listen(port, '127.0.0.1', () => {
      const actual = probe.address().port
      probe.close(() => resolve(actual))
    })
  })
}

/**
 * 找一个能监听的端口：先试首选端口，被占用就往后顺延。
 * 之前只试一个端口，8788 一旦被别的程序占住，应用会静默退出（用户看到的就是「双击没反应」）。
 */
async function freePort(preferred) {
  const candidates = [preferred]
  for (let offset = 1; offset <= 12; offset += 1) candidates.push(preferred + offset)
  for (const candidate of candidates) {
    const port = await probePort(candidate)
    if (port) return port
  }
  return 0
}

function health(port) {
  return new Promise((resolve) => {
    const request = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 800 }, (response) => {
      response.resume()
      resolve(response.statusCode === 200)
    })
    request.on('error', () => resolve(false))
    request.on('timeout', () => { request.destroy(); resolve(false) })
  })
}

async function waitHealth(port, timeout = 30_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await health(port)) return true
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return false
}

function startServer(port) {
  const child = spawn(process.execPath, [ENTRY()], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(port),
      HOST: '127.0.0.1',
      SAGENT_DATA_DIR: process.env.SAGENT_DATA_DIR || app.getPath('userData'),
      /* 不要继承宿主的 NODE_OPTIONS：里面可能有调试/注入脚本，分发后不存在，带着反而行为不一致 */
      NODE_OPTIONS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout.on('data', (chunk) => console.log('[server]', String(chunk).trim()))
  child.stderr.on('data', (chunk) => console.error('[server]', String(chunk).trim()))
  child.on('exit', (code) => {
    if (quitting) return
    console.error(`[server] 退出（code ${code}），窗口会显示连接失败`)
  })
  return child
}

/**
 * 任务跑完、窗口又在后台时，弹系统通知。
 *
 * 页面在后台自己弹不出可靠的通知（Electron 里 Web Notification 依赖系统权限，
 * 窗口最小化到托盘后页面还可能被节流）。交给主进程用 Electron 的 Notification。
 * 点通知把窗口拉回来 —— 否则用户只看到一条提示，还得自己去托盘里找。
 */
ipcMain.on('sagent:notify-done', (_event, payload = {}) => {
  if (!Notification.isSupported()) return
  const title = typeof payload.title === 'string' && payload.title ? payload.title : '任务已完成'
  const body = typeof payload.body === 'string' ? payload.body : ''
  const notice = new Notification({
    title,
    body,
    icon: path.join(__dirname, 'icon.png'),
    /* 声音由页面统一播：系统通知音各机器不一样，有的还被「专注助手」吞掉 */
    silent: true,
  })
  notice.on('click', () => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  })
  notice.show()
})

function createWindow(port) {
  win = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    title: 'Sagent',
    backgroundColor: '#0e1116',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs'),
      spellcheck: false,
    },
  })

  win.loadURL(`http://127.0.0.1:${port}`)
  win.once('ready-to-show', () => win.show())
  win.on('closed', () => { win = null })

  /* 外链走系统浏览器，不要在应用里开新窗口 */
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${port}`)) {
      event.preventDefault()
      if (/^https?:/i.test(url)) void shell.openExternal(url)
    }
  })
}

/**
 * 更新源：环境变量优先，其次 userData/update.json（{"feedUrl": "..."}）。
 * 不写死在代码里 —— 换源不该重新打包。
 */
async function resolveFeedUrl() {
  if (process.env.SAGENT_UPDATE_URL) return process.env.SAGENT_UPDATE_URL
  try {
    const raw = await readFile(path.join(app.getPath('userData'), 'update.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return typeof parsed.feedUrl === 'string' ? parsed.feedUrl : ''
  } catch {
    return ''
  }
}

/**
 * 更新流程。interactive=true 时用对话框把结果说清楚，
 * 后台检查则只在「有更新且下载完成」时打扰用户。
 */
async function runUpdateFlow({ interactive = false, dryRun = false } = {}) {
  const feedUrl = await resolveFeedUrl()
  if (!feedUrl) {
    if (interactive) {
      void dialog.showMessageBox({
        type: 'info',
        title: '检查更新',
        message: '还没有配置更新源',
        detail: '在数据目录放一个 update.json：{"feedUrl": "https://你的地址/updates"}',
      })
    }
    return { ok: false, reason: 'no-feed' }
  }

  let found
  try {
    found = await checkForUpdate({ feedUrl, currentVersion: app.getVersion() })
  } catch (error) {
    if (interactive) {
      void dialog.showMessageBox({ type: 'warning', title: '检查更新失败', message: String(error.message ?? error) })
    }
    console.error('[update] 检查失败：', error.message)
    return { ok: false, reason: 'check-failed', message: String(error.message ?? error) }
  }

  if (!found.available) {
    if (interactive) {
      void dialog.showMessageBox({ type: 'info', title: '检查更新', message: found.reason })
    }
    console.log(`[update] ${found.reason}`)
    return { ok: true, available: false, reason: found.reason }
  }

  console.log(`[update] ${found.reason}，开始下载`)
  let downloaded
  try {
    downloaded = await downloadUpdate({
      manifest: found.manifest,
      destDir: path.join(app.getPath('temp'), 'sagent-update'),
    })
  } catch (error) {
    console.error('[update] 下载失败：', error.message)
    if (interactive) {
      void dialog.showMessageBox({ type: 'error', title: '下载更新失败', message: String(error.message ?? error) })
    }
    return { ok: false, reason: 'download-failed', message: String(error.message ?? error) }
  }

  console.log(`[update] 已下载并校验 ${downloaded.file}（${downloaded.bytes} 字节）`)

  if (dryRun) {
    console.log(`[update] dry-run：跳过安装。version=${found.manifest.version} file=${downloaded.file}`)
    return { ok: true, available: true, dryRun: true, version: found.manifest.version, file: downloaded.file }
  }

  const answer = await dialog.showMessageBox({
    type: 'info',
    title: '更新已就绪',
    message: `新版本 ${found.manifest.version} 已下载并校验通过`,
    detail: found.manifest.notes ? String(found.manifest.notes) : '现在重启安装，还是下次自己装？',
    buttons: ['立即重启安装', '稍后'],
    defaultId: 0,
    cancelId: 1,
  })
  if (answer.response !== 0) {
    console.log('[update] 用户选择稍后安装')
    return { ok: true, available: true, deferred: true }
  }

  /* NSIS 静默安装；先退出应用，避免文件占用 */
  const { spawn } = require('node:child_process')
  const installer = spawn(downloaded.file, ['/S'], { detached: true, stdio: 'ignore', windowsHide: true })
  installer.unref()
  quitting = true
  setTimeout(() => app.quit(), 300)
  return { ok: true, available: true, installing: true }
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'))
  tray = new Tray(icon.resize({ width: 16, height: 16 }))
  tray.setToolTip('Sagent')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示窗口', click: () => { if (win) { win.show(); win.focus() } else if (server) createWindow(server.port) } },
    { label: '打开数据目录', click: () => void shell.openPath(app.getPath('userData')) },
    { label: '检查更新…', click: () => void runUpdateFlow({ interactive: true }) },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit() } },
  ]))
  tray.on('double-click', () => { if (win) win.show() })
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus() }
  })

  app.whenReady().then(async () => {
    /* 更新自检：只跑检查与下载校验，不开服务、不弹窗 */
    if (process.env.SAGENT_UPDATE_DRYRUN === '1') {
      const outcome = await runUpdateFlow({ dryRun: true })
      console.log(`[update] 结果 ${JSON.stringify(outcome)}`)
      quitting = true
      app.quit()
      return
    }

    const port = await freePort(Number(process.env.SAGENT_PORT) || 8788)
    if (!port) {
      console.error('没有可用端口')
      /* 不能再静默退出：用户双击图标会以为程序坏了 */
      dialog.showErrorBox(
        'Sagent 无法启动',
        '本地端口 8788–8800 全部被占用，服务起不来。\n\n' +
        '常见原因：上一次的服务进程没退干净，或别的程序占了这些端口。\n' +
        '可设置环境变量 SAGENT_PORT 指定其它端口后重试。',
      )
      app.quit()
      return
    }

    server = startServer(port)
    server.port = port

    const ready = await waitHealth(port, 30_000)
    if (!ready) {
      console.error('本地服务没有在 30 秒内就绪')
    }

    /* 自检模式：只要服务，不弹窗（打包验证用） */
    if (process.env.SAGENT_NO_WINDOW === '1') {
      console.log(`[sagent] headless ready on ${port}`)
      return
    }

    createWindow(port)
    createTray()

    /* 启动后静默检查一次；只有下载完成才弹窗，避免每天开机被问一次 */
    if (app.isPackaged) {
      setTimeout(() => { void runUpdateFlow({ interactive: false }) }, 8000)
    }
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(port) })
  })

  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', () => {
    quitting = true
    if (server) {
      server.kill()
      server = null
    }
  })
}
