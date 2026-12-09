const { app, BrowserWindow, Menu, Tray, nativeImage, shell } = require('electron')
const { spawn } = require('node:child_process')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')

/**
 * 桌面壳：Electron 只做三件事 —— 拉起本地服务、开一个窗口、退出时收干净。
 *
 * 后端还是原来那套（Node + SQLite），用 Electron 自带的 Node 运行编译后的 JS：
 * ELECTRON_RUN_AS_NODE=1 + process.execPath。这样不用额外装 Node，
 * 也不会出现「用户机器上没有 node」这种分发问题。
 *
 * 数据放在 app.getPath('userData')，不跟安装目录混在一起，升级不会丢。
 */

let server = null
let win = null
let tray = null
let quitting = false

const ENTRY = () => app.isPackaged
  ? path.join(process.resourcesPath, 'app.asar.unpacked', 'build', 'server', 'index.js')
  : path.join(__dirname, '..', 'build', 'server', 'index.js')

function freePort(preferred) {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', () => resolve(0))
    probe.listen(preferred, '127.0.0.1', () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  })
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

function createTray() {
  const icon = nativeImage.createFromPath(path.join(__dirname, 'icon.png'))
  tray = new Tray(icon.resize({ width: 16, height: 16 }))
  tray.setToolTip('Sagent')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示窗口', click: () => { if (win) { win.show(); win.focus() } else if (server) createWindow(server.port) } },
    { label: '打开数据目录', click: () => void shell.openPath(app.getPath('userData')) },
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
    const port = await freePort(Number(process.env.SAGENT_PORT) || 8788)
    if (!port) {
      console.error('没有可用端口')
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
