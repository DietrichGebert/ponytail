export type Tests = {
  state: 'none' | 'pass' | 'fail' | 'stale'
  passed?: number
  failed?: number
  label?: string // Imported rows can have an empty or unfamiliar test result.
}

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number }

// Background work (#1795): a run is a background task from launch to its notification; a span is a time
// a loop (a subagent's id, or 'main') was already timed, by a turn or by a run counted before.
export type Span = { loop: string, start: number, end: number }
export type BackgroundRun = { id: string, loop: string, start: number, end?: number }
export type Background = { runs: BackgroundRun[], spans: Span[], open: string[] }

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
  background?: Background
}

declare module 'claude-code' {
  interface PluginState {
    ponytail: { band: Band }
  }
}
