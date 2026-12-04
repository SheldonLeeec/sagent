const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('sagentDesktop', {
  chooseDirectory: (defaultPath) => ipcRenderer.invoke('workspace:choose-directory', defaultPath),
  openDirectory: (target) => ipcRenderer.invoke('workspace:open-directory', target),
  appInfo: () => ipcRenderer.invoke('app:info'),
  getSessionToken: () => ipcRenderer.invoke('session:get-token'),
  update: {
    state: () => ipcRenderer.invoke('update:state'),
    check: () => ipcRenderer.invoke('update:check'),
    download: () => ipcRenderer.invoke('update:download'),
    install: () => ipcRenderer.invoke('update:install'),
    source: (value) => ipcRenderer.invoke('update:source', value),
    onState: (handler) => {
      const listener = (_event, state) => handler(state)
      ipcRenderer.on('update:event', listener)
      return () => ipcRenderer.removeListener('update:event', listener)
    },
  },
})
