export type Tests = {
  state: 'none' | 'pass' | 'fail' | 'stale'
  passed?: number
  failed?: number
}

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number }

export type Band = {
  level: string
  model: string
  cost: number
  spent: number
  turns: number
  turnCosts: number[]
  tokens: Tokens
  busyMs: number
  name: string
  project: string
  session: string
  transcript: string
  reused: string[]
  created: string[]
  removed: string[]
  openCallers: string[]
  tests: Tests
  details: boolean
}

// How far the band has read one transcript, and what it found there.
export type Scan = {
  file: string
  offset: number
  models: Record<string, number>
}

declare module 'claude-code' {
  interface PluginState {
    ponytail: { band: Band; scan: Scan }
  }
}
