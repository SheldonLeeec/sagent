/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 设成 mock 就用演示适配器，不连本地服务 */
  readonly VITE_ADAPTER?: 'mock' | 'http'
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
