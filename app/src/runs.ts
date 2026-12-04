import type { Entry, Provider, Role } from './model.ts'
import type { Graph } from './workflow.ts'

export type RunInput = {
  mode: 'meeting' | 'flow'
  meetingIdentityVersion?: 1
  topic: string
  host: Role
  participants: Role[]
  roles: Role[]
  providers: Provider[]
  rounds: number
  graph: Graph
  directory: string
  skills: string[]
  fullAccess: boolean
}

export type RunSnapshot = {
  id: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  entries: Entry[]
}

