import type { Role, RoleGroup, Workspace } from '../data'

/**
 * 存储端口。
 *
 * 现在只有 LocalStore（localStorage）。以后上线上服务时写一个 HttpStore，
 * 方法签名不变 —— 所以这里全部是 async，哪怕本地实现是同步的。
 *
 * `loadSync` 是可选的快路径：本地存储能同步读，用它避免首屏闪一下空状态。
 * 远端实现没有这个方法，App 会先用默认值渲染，再等 `load()` 回来覆盖。
 */
export type AppData = {
  workspaces: Workspace[]
  roles: Role[]
  groups: RoleGroup[]
  roleUsage: Record<string, number>
}

export type Store = {
  load(): Promise<Partial<AppData>>
  loadSync?(): Partial<AppData>
  saveWorkspaces(list: Workspace[]): Promise<void>
  saveRoles(list: Role[]): Promise<void>
  saveGroups(list: RoleGroup[]): Promise<void>
  saveRoleUsage(map: Record<string, number>): Promise<void>
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

const KEYS = {
  workspaces: 'sagent-workspaces',
  roles: 'sagent-roles',
  groups: 'sagent-groups',
  roleUsage: 'sagent-role-usage',
} as const

function readJson<T>(storage: StorageLike, key: string): T | undefined {
  try {
    const raw = storage.getItem(key)
    if (!raw) return undefined
    return JSON.parse(raw) as T
  } catch {
    /* 坏数据当作没有，不要因为一条脏记录整个界面起不来 */
    return undefined
  }
}

function writeJson(storage: StorageLike, key: string, value: unknown) {
  try {
    storage.setItem(key, JSON.stringify(value))
  } catch {
    /* 配额满或隐私模式：静默失败，界面照常可用 */
  }
}

export function createLocalStore(storage: StorageLike): Store {
  const read = (): Partial<AppData> => ({
    workspaces: readJson<Workspace[]>(storage, KEYS.workspaces),
    roles: readJson<Role[]>(storage, KEYS.roles),
    groups: readJson<RoleGroup[]>(storage, KEYS.groups),
    roleUsage: readJson<Record<string, number>>(storage, KEYS.roleUsage),
  })

  return {
    loadSync: read,
    load: async () => read(),
    saveWorkspaces: async (list) => writeJson(storage, KEYS.workspaces, list),
    saveRoles: async (list) => writeJson(storage, KEYS.roles, list),
    saveGroups: async (list) => writeJson(storage, KEYS.groups, list),
    saveRoleUsage: async (map) => writeJson(storage, KEYS.roleUsage, map),
  }
}

/** 测试与「证明端口是干净的」用：内存实现，行为与 LocalStore 一致 */
export function createMemoryStore(seed: Partial<AppData> = {}): Store & { snapshot(): Partial<AppData> } {
  let data: Partial<AppData> = { ...seed }
  return {
    loadSync: () => ({ ...data }),
    load: async () => ({ ...data }),
    saveWorkspaces: async (list) => { data = { ...data, workspaces: list } },
    saveRoles: async (list) => { data = { ...data, roles: list } },
    saveGroups: async (list) => { data = { ...data, groups: list } },
    saveRoleUsage: async (map) => { data = { ...data, roleUsage: map } },
    snapshot: () => ({ ...data }),
  }
}

/**
 * 服务端存储：对话与工作区落盘到本机 SQLite，localStorage 退化成首屏缓存。
 *
 * 之前只有 LocalStore，清一次浏览器缓存就把所有对话丢了。这里做三件事：
 * 1. load 先问服务端；服务端空就回退本地（首次启动把旧数据迁上去）；
 * 2. saveWorkpaces 先写本地（首屏快），再防抖同步到服务端；
 * 3. 同步按对话做增量：只有内容变了的才 PUT，避免每来一个字就传整棵树。
 */
export function createServerStore(storage: StorageLike): Store {
  const local = createLocalStore(storage)
  let timer: ReturnType<typeof setTimeout> | undefined
  let latest: Workspace[] = []
  let queue: Promise<unknown> = Promise.resolve()
  const sent = new Map<string, string>()

  /* 只对「内容真的变了」敏感：条目数、最后一条的长度与运行状态 */
  const signatureOf = (chat: Workspace['conversations'][number]): string => {
    const last = chat.entries[chat.entries.length - 1]
    return JSON.stringify([
      chat.title,
      chat.role,
      chat.updatedAt,
      chat.entries.length,
      last?.id ?? '',
      last?.text?.length ?? 0,
      last?.running ? 1 : 0,
      last?.trace?.length ?? 0,
    ])
  }

  const put = async (url: string, init: RequestInit) => {
    await fetch(url, { ...init, headers: { 'content-type': 'application/json' } }).catch(() => undefined)
  }

  const flush = async () => {
    const list = latest
    const metas = list.map(({ id, name, directory, fullAccess }) => ({ id, name, directory, fullAccess }))
    await put('/api/workspaces', { method: 'PUT', body: JSON.stringify({ items: metas }) })

    const alive = new Set<string>()
    for (const workspace of list) {
      for (const chat of workspace.conversations) {
        alive.add(chat.id)
        const signature = signatureOf(chat)
        if (sent.get(chat.id) === signature) continue
        sent.set(chat.id, signature)
        await put(`/api/conversations/${encodeURIComponent(chat.id)}`, {
          method: 'PUT',
          body: JSON.stringify({ workspaceId: workspace.id, data: chat }),
        })
      }
    }

    for (const id of [...sent.keys()]) {
      if (alive.has(id)) continue
      sent.delete(id)
      await put(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' })
    }
  }

  return {
    ...local,

    async load() {
      try {
        const response = await fetch('/api/state')
        if (response.ok) {
          const state = await response.json() as { workspaces?: Workspace[] }
          if (state.workspaces?.length) {
            /* 服务端是权威：本地只是上次的缓存 */
            for (const workspace of state.workspaces) {
              for (const chat of workspace.conversations) sent.set(chat.id, signatureOf(chat))
            }
            return { workspaces: state.workspaces }
          }
        }
      } catch {
        /* 服务端没起来：退回本地，界面照常可用 */
      }
      return local.load()
    },

    saveWorkspaces(list: Workspace[]) {
      void local.saveWorkspaces(list)
      latest = list
      if (timer) clearTimeout(timer)
      /* 流式输出时 spaces 每个 delta 都变；1 秒合并一次足够 */
      timer = setTimeout(() => {
        queue = queue.then(flush).catch(() => undefined)
      }, 1000)
      return Promise.resolve()
    },
  }
}
