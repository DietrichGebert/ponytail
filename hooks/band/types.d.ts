export type Tests = {
  state: 'none' | 'pass' | 'fail' | 'stale'
  passed?: number
  failed?: number
  label?: string // Imported rows can have an empty or unfamiliar test result.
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
  restoredRow?: Record<string, string>
  ledgerReadFailed?: boolean
  ledgerKey?: string
  session: string
  workers?: { id: string, started: string, turns: number, tokens: number, agentMinutes: number }[]
  interactive?: boolean
  transcript: string
  reused: string[]
  created: string[]
  removed: string[]
  openCallers: string[]
  tests: Tests
  details: boolean
  picking: boolean // The desktop's one-row view shows the four levels in place of the current one.
}

declare module 'claude-code' {
  interface PluginState {
    ponytail: { band: Band }
  }
}
