const { contextBridge, ipcRenderer } = require('electron')

/**
 * 渲染进程与桌面壳之间唯一的桥。
 *
 * 只暴露「任务跑完了，提醒一下」这一件事：窗口在后台时，页面自己弹不出
 * 系统通知（Web Notification 在 Electron 里也不稳），得交给主进程。
 * 别把 ipcRenderer 整个丢给页面 —— 那等于把 Node 能力全开出去。
 */
contextBridge.exposeInMainWorld('sagent', {
  notifyDone: (payload) => ipcRenderer.send('sagent:notify-done', payload),
})
