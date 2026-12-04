import type { UpdateState } from './Updater'

export type AppInfo = {
  version: string
  data: string
  packaged: boolean
  electron: string
  node: string
  platform: string
}

declare global {
  interface Window {
    sagentDesktop?: {
      chooseDirectory: (defaultPath?: string) => Promise<string | null>
      openDirectory: (target: string) => Promise<void>
      appInfo: () => Promise<AppInfo>
      getSessionToken: () => Promise<string | null>
      update: {
        state: () => Promise<UpdateState>
        check: () => Promise<UpdateState>
        download: () => Promise<UpdateState>
        install: () => Promise<UpdateState>
        source: (value?: { url: string; autoCheck?: boolean }) => Promise<UpdateState>
        onState: (handler: (state: UpdateState) => void) => () => void
      }
    }
  }
}

export {}
