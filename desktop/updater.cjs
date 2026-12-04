const { app, ipcMain } = require('electron')
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

// 更新源按优先级解析：环境变量 > 用户设置 > 打包时写入的 app-update.yml。
// 默认值要与 scripts/build-installer.mjs 里的 publish.url 保持一致。
const DEFAULT_FEED = 'http://127.0.0.1:4319/latest'
const SETTING_FILE = 'update.json'

function readSetting(userData) {
  const file = join(userData, SETTING_FILE)
  if (!existsSync(file)) return {}
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function normalize(url) {
  const text = String(url || '').trim()
  if (!text) return ''
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('更新源必须是完整的 http(s) 地址')
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('更新源只支持 http 或 https')
  return text.replace(/\/+$/, '')
}

function releaseNotes(value) {
  if (typeof value === 'string') return value.trim().slice(0, 600)
  if (Array.isArray(value)) {
    return value.map((item) => String(item && item.note ? item.note : '')).join('\n').trim().slice(0, 600)
  }
  return ''
}

/**
 * 应用内更新。未打包的运行没有 app-update.yml，也不该自己替换自己，
 * 因此状态固定为 unsupported，由界面提示改用安装版。
 */
function createUpdater({ userData, getWindow, stopBackend }) {
  const setting = readSetting(userData)
  const state = {
    status: app.isPackaged ? 'idle' : 'unsupported',
    current: app.getVersion(),
    version: '',
    percent: 0,
    bytes: 0,
    total: 0,
    error: '',
    notes: '',
    feed: '',
    autoCheck: setting.autoCheck !== false,
  }
  try {
    state.feed = normalize(process.env.SAGENT_UPDATE_URL || setting.url || DEFAULT_FEED)
  } catch {
    state.feed = DEFAULT_FEED
  }
  let updater
  let ready = false

  const publish = () => {
    const window = getWindow()
    if (window && !window.isDestroyed()) window.webContents.send('update:event', { ...state })
    return { ...state }
  }

  const fail = (error) => {
    state.status = 'error'
    state.error = String(error && error.message ? error.message : error).replace(/\s+/g, ' ').slice(0, 300)
    state.percent = 0
    return publish()
  }

  function attach() {
    if (ready || !app.isPackaged) return
    // 依赖放在 require 内部：源码运行没有该模块，也不应触发加载。
    const { autoUpdater } = require('electron-updater')
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true
    // 产品仍以测试版分发，允许预发布版本参与比较。
    autoUpdater.allowPrerelease = true
    autoUpdater.logger = null
    if (state.feed) autoUpdater.setFeedURL({ provider: 'generic', url: state.feed })

    autoUpdater.on('checking-for-update', () => {
      state.status = 'checking'
      state.error = ''
      publish()
    })
    autoUpdater.on('update-available', (info) => {
      state.status = 'available'
      state.version = info && info.version ? info.version : ''
      state.notes = releaseNotes(info && info.releaseNotes)
      state.percent = 0
      publish()
    })
    autoUpdater.on('update-not-available', () => {
      state.status = 'none'
      state.version = ''
      state.percent = 0
      publish()
    })
    autoUpdater.on('download-progress', (progress) => {
      state.status = 'downloading'
      state.percent = Math.max(0, Math.min(100, Number(progress && progress.percent) || 0))
      state.bytes = Number(progress && progress.transferred) || 0
      state.total = Number(progress && progress.total) || 0
      publish()
    })
    autoUpdater.on('update-downloaded', (info) => {
      state.status = 'downloaded'
      state.version = info && info.version ? info.version : state.version
      state.percent = 100
      publish()
    })
    autoUpdater.on('error', (error) => fail(error))
    updater = autoUpdater
    ready = true
  }

  function register(guard) {
    ipcMain.handle('update:state', (event) => {
      guard(event)
      return { ...state }
    })
    ipcMain.handle('update:check', async (event) => {
      guard(event)
      if (!app.isPackaged) return publish()
      if (state.status === 'downloading') return { ...state }
      try {
        attach()
        if (state.status === 'downloaded') return { ...state }
        state.status = 'checking'
        state.error = ''
        publish()
        await updater.checkForUpdates()
      } catch (error) {
        fail(error)
      }
      return { ...state }
    })
    ipcMain.handle('update:download', async (event) => {
      guard(event)
      if (!app.isPackaged) return publish()
      if (state.status !== 'available' && state.status !== 'error') return { ...state }
      try {
        attach()
        state.status = 'downloading'
        state.percent = 0
        publish()
        await updater.downloadUpdate()
      } catch (error) {
        fail(error)
      }
      return { ...state }
    })
    ipcMain.handle('update:install', async (event) => {
      guard(event)
      if (!app.isPackaged) throw new Error('源码运行不支持自动安装')
      if (state.status !== 'downloaded') throw new Error('新版本还没有下载完')
      attach()
      // 先把本机服务停干净，再交给安装程序替换文件，避免 node.exe 仍被占用。
      await stopBackend()
      state.status = 'installing'
      publish()
      setImmediate(() => updater.quitAndInstall(false, true))
      return { ...state }
    })
    ipcMain.handle('update:source', async (event, value) => {
      guard(event)
      if (value === undefined) return { ...state }
      let url
      try {
        url = normalize(value && value.url)
      } catch (error) {
        throw new Error(error.message)
      }
      if (!url) throw new Error('更新源不能为空')
      mkdirSync(userData, { recursive: true })
      const next = { url, autoCheck: (value && value.autoCheck) !== false }
      writeFileSync(join(userData, SETTING_FILE), JSON.stringify(next, null, 2))
      state.feed = url
      state.autoCheck = next.autoCheck
      state.status = 'idle'
      state.error = ''
      if (ready) updater.setFeedURL({ provider: 'generic', url })
      return publish()
    })
  }

  // 启动后延迟自动检查一次：离线或更新源未启动时静默失败，不打扰用户。
  function autoCheck(delay = 8000) {
    if (!app.isPackaged || !state.autoCheck) return
    const timer = setTimeout(() => {
      if (state.status !== 'idle') return
      try {
        attach()
        updater.checkForUpdates().catch(() => {})
      } catch { /* 没有 app-update.yml 时忽略 */ }
    }, delay)
    timer.unref()
  }

  // 无界面验收入口：安装版可以用 --update-check [--download] 检查并下载，
  // 把结果以 JSON 打到 stdout，供脚本判断差分下载是否生效。
  async function headless({ download = false } = {}) {
    if (!app.isPackaged) throw new Error('未打包的运行不支持更新检查')
    attach()
    const result = await updater.checkForUpdates()
    const report = {
      current: state.current,
      feed: state.feed,
      // checkForUpdates 无论有没有新版本都会返回对象，真正的判断位是 isUpdateAvailable。
      available: Boolean(result && result.isUpdateAvailable),
      version: result && result.updateInfo ? result.updateInfo.version : '',
      downloaded: false,
      bytes: 0,
    }
    if (report.available && download) {
      await updater.downloadUpdate()
      report.downloaded = state.status === 'downloaded'
      report.bytes = state.total
    }
    return report
  }

  return { register, autoCheck, headless, state, publish }
}

module.exports = { createUpdater, DEFAULT_FEED }
