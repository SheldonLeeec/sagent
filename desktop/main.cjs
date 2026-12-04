const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron')
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { existsSync, mkdtempSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { isAbsolute, join, resolve } = require('node:path')
const { createCredentialStore } = require('./credentials.cjs')
const { createUpdater } = require('./updater.cjs')

const smoke = process.argv.includes('--smoke-test')
const review = !app.isPackaged && process.argv.includes('--review-ui')
const updateCli = process.argv.includes('--update-check')
const port = smoke ? 4198 : review ? 4199 : 4181
const origin = `http://127.0.0.1:${port}`
const runtime = join(process.resourcesPath, 'runtime')
const project = app.isPackaged ? join(runtime, 'app') : resolve(__dirname, '..', 'app')
const backendScript = app.isPackaged ? join(runtime, 'backend.mjs') : join(__dirname, 'backend.mjs')
const token = randomBytes(32).toString('hex')
let window
let backend
let quitting = false

app.setName('Sagent')
if (smoke || review) app.setPath('userData', process.env.SAGENT_SMOKE_PROFILE || mkdtempSync(join(tmpdir(), 'sagent-desktop-smoke-')))
else app.setPath('userData', join(app.getPath('appData'), 'Sagent'))
app.setAppUserModelId('com.sheldonleeec.sagent')

function stopBackend() {
  return new Promise((done) => {
    const child = backend
    if (!child) return done()
    quitting = true
    const timeout = setTimeout(() => { child.kill(); done() }, 3000)
    child.once('exit', () => { clearTimeout(timeout); done() })
    if (child.connected) child.send({ stop: true })
    else child.kill()
  })
}

const updater = createUpdater({ userData: app.getPath('userData'), getWindow: () => window, stopBackend })

function startBackend() {
  if (!existsSync(join(project, 'dist', 'index.html'))) {
    throw new Error('缺少应用构建产物，请先在仓库根目录运行 npm --prefix app run build。')
  }
  const executable = app.isPackaged ? join(runtime, 'node.exe') : process.env.npm_node_execpath || 'node.exe'
  return new Promise((ready, reject) => {
    backend = spawn(executable, [backendScript, String(port)], {
      cwd: project,
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '',
        SAGENT_DESKTOP_TOKEN: token, SAGENT_RUNTIME_DIR: join(app.getPath('userData'), 'runtime'),
        SAGENT_DEFAULT_WORKSPACE: app.isPackaged ? (smoke ? app.getPath('userData') : app.getPath('documents')) : '',
        SAGENT_DEV_ENV_FILE: app.isPackaged ? '' : resolve(project, '..', '.env'),
        Path: app.isPackaged ? runtime + ';' + (process.env.Path || '') : process.env.Path },
    })
    const child = backend
    const credentials = createCredentialStore(join(app.getPath('userData'), 'credentials'))
    child.on('message', async (message) => {
      if (typeof message?.credentialRequest !== 'string') return
      const response = { credentialReply: message.credentialRequest }
      try {
        response.value = await credentials.request(message)
      } catch {
        response.error = '无法读取或保存 Windows 加密凭据'
      }
      if (child.connected) child.send(response, () => {})
    })
    let stderr = ''
    backend.stderr.setEncoding('utf8').on('data', (text) => { stderr = (stderr + text).slice(-1200) })
    const timer = setTimeout(() => reject(new Error('本机服务启动超时')), 60000)
    backend.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    backend.once('exit', (code) => {
      clearTimeout(timer)
      backend = undefined
      if (!quitting && window) {
        if (!smoke) dialog.showErrorBox('Sagent 服务已退出', '请重新打开 Sagent，以恢复未结束的运行。')
        app.exit(1)
      }
      reject(new Error(stderr.trim() || `本机服务启动失败（${code}）`))
    })
    backend.once('message', (message) => {
      clearTimeout(timer)
      if (message.ready === true) ready()
      else reject(new Error(message.error || '本机服务启动失败'))
    })
  })
}

async function createWindow() {
  const profile = session.fromPartition('persist:sagent-desktop')
  profile.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  profile.setPermissionCheckHandler(() => false)
  profile.webRequest.onBeforeSendHeaders({ urls: [`${origin}/api/*`] }, (details, callback) => {
    callback({ requestHeaders: { ...details.requestHeaders, 'X-Sagent-Desktop': token } })
  })
  profile.webRequest.onHeadersReceived({ urls: [`${origin}/*`] }, (details, callback) => {
    callback({ responseHeaders: {
      ...details.responseHeaders,
      'Content-Security-Policy': ["default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; frame-ancestors 'none'"],
    } })
  })
  window = new BrowserWindow({
    width: 1220, height: 820, minWidth: 820, minHeight: 560,
    backgroundColor: '#1a1a1d', title: review ? 'Sagent 界面验收' : 'Sagent', show: false, autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), session: profile, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, backgroundThrottling: !smoke },
  })
  if (review) window.on('page-title-updated', (event) => event.preventDefault())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== origin) event.preventDefault()
  })
  window.webContents.on('will-redirect', (event, url) => {
    if (new URL(url).origin !== origin) event.preventDefault()
  })
  if (!smoke) window.once('ready-to-show', () => window.show())
  await window.loadURL(origin)
  if (smoke) {
    const snapshot = await window.webContents.executeJavaScript(`(async () => {
      const authenticated = await fetch('/api/info').then((result) => result.ok)
      return { title: document.title, authenticated, modes: document.querySelector('.segmented')?.textContent }
    })()`)
    const persisted = await window.webContents.executeJavaScript(`(() => {
      const previous = localStorage.getItem('sagent-installation-probe') === 'saved'
      localStorage.setItem('sagent-installation-probe', 'saved')
      return previous
    })()`)
    if (process.env.SAGENT_SMOKE_EXPECT_PERSISTENCE && !persisted) throw new Error('重新安装后未读取到原有桌面数据')
    const external = await fetch(origin + '/api/info')
    if (snapshot.title !== 'Sagent' || !snapshot.authenticated || !snapshot.modes?.includes('工作流') || external.status !== 401) {
      throw new Error('窗口、三种模式或本机接口授权未通过检查')
    }
    await require('./scripts/credential-smoke.cjs').verifyDesktopCredentials(window, join(app.getPath('userData'), 'credentials'))
    await require('./scripts/markdown-smoke.cjs').verifyDesktopMarkdown(window)
    if (!app.isPackaged && process.env.SAGENT_UI_SCREENSHOTS) {
      await require('./scripts/ui-smoke.cjs').verifyDesktopLayout(window, process.env.SAGENT_UI_SCREENSHOTS)
    }
    if (app.isPackaged) await require('./scripts/packaged-smoke.cjs').verifyPackagedWorkflow(window, app.getPath('userData'))
    if (process.env.SAGENT_SMOKE_REPORT) writeFileSync(process.env.SAGENT_SMOKE_REPORT, JSON.stringify({ packaged: app.isPackaged, app: app.getVersion(), persisted }))
    console.log('Desktop smoke passed: authenticated API, encrypted credentials, Markdown tables in all three modes')
    app.quit()
  }
}

if (updateCli) {
  // 无窗口验收：检查更新，可选下载，结果以单行 JSON 输出，供发布脚本判断。
  app.whenReady().then(async () => {
    try {
      const report = await updater.headless({ download: process.argv.includes('--download') })
      console.log('UPDATE_RESULT ' + JSON.stringify(report))
      app.exit(0)
    } catch (error) {
      console.log('UPDATE_RESULT ' + JSON.stringify({ error: String(error && error.message ? error.message : error) }))
      app.exit(1)
    }
  })
} else if (!app.requestSingleInstanceLock()) app.quit()
else {
  const guard = (event) => {
    const trusted = window && event.sender === window.webContents
      && event.senderFrame === window.webContents.mainFrame
      && new URL(event.senderFrame.url).origin === origin
    if (!trusted) throw new Error('无权访问桌面接口')
  }
  ipcMain.handle('session:get-token', (event) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame
      || new URL(event.senderFrame.url).origin !== origin) return null
    return token
  })
  ipcMain.handle('workspace:choose-directory', async (event, initial) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame
      || new URL(event.senderFrame.url).origin !== origin) throw new Error('无权打开文件夹选择器')
    const defaultPath = typeof initial === 'string' && isAbsolute(initial) && existsSync(initial)
      ? initial : app.getPath('documents')
    const { canceled, filePaths } = await dialog.showOpenDialog(window, {
      title: '选择工作区文件夹', defaultPath, buttonLabel: '选择此文件夹', properties: ['openDirectory'],
    })
    return canceled ? null : filePaths[0] || null
  })
  ipcMain.handle('workspace:open-directory', async (event, target) => {
    guard(event)
    if (typeof target !== 'string' || !isAbsolute(target)) throw new Error('工作区路径无效')
    if (!existsSync(target)) throw new Error('工作区目录不存在')
    const failure = await shell.openPath(target)
    if (failure) throw new Error(failure)
  })
  ipcMain.handle('app:info', (event) => {
    guard(event)
    return {
      version: app.getVersion(),
      data: app.getPath('userData'),
      packaged: app.isPackaged,
      electron: process.versions.electron,
      node: process.versions.node,
      platform: `${process.platform}-${process.arch}`,
    }
  })
  app.on('second-instance', () => {
    if (!window || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })
  updater.register(guard)
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', (event) => {
    if (!backend || quitting) return
    event.preventDefault()
    stopBackend().then(() => app.quit())
  })
  app.whenReady().then(async () => {
    await startBackend()
    await createWindow()
    if (!smoke && !review) updater.autoCheck()
  }).catch((error) => {
    if (!smoke) dialog.showErrorBox('Sagent 启动失败', error.message)
    else console.error(error.message)
    backend?.kill()
    app.exit(1)
  })
}










