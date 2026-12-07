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
