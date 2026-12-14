// Pure helpers for the band: no `$`, so the tests call them directly.

import { definitionRules } from './definition-search.mjs'
import { duration, elapsed, fmtTokens, parseCsv } from './board'
import type { Band, Tokens } from './types'

export { DEF_PATH_ENV, DEF_PATHS, GREP_DEFS } from './definition-search.mjs'
export { duration, elapsed, fmtTokens }

// Same skip rules as ponytail-map.js: tests, vendored and generated code are not "reuse".
const SKIP_DIR = /(^|\/)(node_modules|\.git|dist|build|out|vendor|venv|\.venv|__pycache__|coverage|\.next|target|migrations|fixtures|tests?|__tests__|spec)(\/|$)/
const SKIP_FILE = /(^|\/)(test_[^/]*|[^/]*(_test|\.test|\.spec|\.gen|\.min|\.d)\.[a-z]+)$/

// Names too generic to say anything about reuse.
const GENERIC = new Set(['main', 'init', 'run', 'get', 'set', 'test', 'setup', 'open', 'close', 'read', 'write', 'start', 'stop', 'load', 'save', 'update', 'create', 'delete', 'handle', 'render', 'index', 'new', 'call', 'apply'])

export const isCode = (file: string) => definitionRules(file) !== undefined

export const isSource = (file: string) => isCode(file) && !SKIP_DIR.test(file) && !SKIP_FILE.test(file)

export function defsIn(file: string, text: string): string[] {
  const rules = definitionRules(file) ?? []
  const names = new Set<string>()
  for (const re of rules) for (const m of text.matchAll(re)) if (m[1]) names.add(m[1])
  return [...names]
}

export type Hit = { file: string; line: string; text: string }

// `git grep -n` output, one "file:line:text" row each.
export const hits = (stdout: string): Hit[] =>
  stdout.split('\n').flatMap(row => {
    const m = /^(.+?):(\d+):(.*)$/.exec(row)
    return m ? [{ file: m[1] ?? '', line: m[2] ?? '', text: m[3] ?? '' }] : []
  })

// Existing definitions, name -> "file:line".
export function parseDefs(stdout: string): Map<string, string> {
  const known = new Map<string, string>()
  for (const hit of hits(stdout)) {
    if (!isSource(hit.file)) continue
    for (const name of defsIn(hit.file, hit.text.trimStart())) {
      if (!known.has(name)) known.set(name, `${hit.file}:${hit.line}`)
    }
  }
  return known
}

// Lines of `after` that `before` did not have: what an edit added.
export function addedLines(before: string, after: string): string {
  const old = new Set(before.split('\n'))
  return after.split('\n').filter(line => !old.has(line)).join('\n')
}

// Known names the added code calls, skipping its own new definitions.
export function callsIn(text: string, known: Map<string, string>, own: string[]): string[] {
  const names = new Set<string>()
  for (const m of text.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
    const name = m[1] ?? ''
    if (known.has(name) && !own.includes(name) && !GENERIC.has(name.toLowerCase())) names.add(name)
  }
  return [...names]
}

// Whether a file lies under the project root; Windows paths may use either slash.
export function inProject(file: string, root: string): boolean {
  const f = file.replace(/\\/g, '/')
  const r = root.replace(/\\/g, '/').replace(/\/+$/, '')
  return f === r || f.startsWith(`${r}/`)
}

const TEST_CMD = /\b(npm (run )?test|pnpm (run )?test|yarn test|bun test|npx (jest|vitest)|jest|vitest|pytest|python3? -m pytest|go test|cargo test|mvn test|gradle test|rspec|phpunit|dotnet test|node --test|deno test|make test)\b/

export const isTestCommand = (command: string) => TEST_CMD.test(command)

// Pass and fail counts from common runners: pytest, jest/vitest, cargo, node --test, TAP.
export function testCounts(output: string): { passed?: number; failed?: number } {
  const num = (re: RegExp) => {
    const m = re.exec(output)
    return m ? Number(m[1]) : undefined
  }
  return {
    passed: num(/(\d+) (?:passed|passing)\b/) ?? num(/(?:ℹ |# )pass (\d+)/),
    failed: num(/(\d+) (?:failed|failing)\b/) ?? num(/(?:ℹ |# )fail (\d+)/),
  }
}

// split: the cell's breakdown as fractions in KINDS order, drawn as one colored bar.
export type Col = { key: string; label: string; value: string; sub: string; tone?: 'warning' | 'success' | 'error'; split?: number[] }

// Price per token relative to uncached input; the ratios hold across Claude models.
// shortcut: every cache write is priced as the 1-hour cache (2×); 5-minute writes (1.25×) are overstated. Split by TTL if the engine reports it.
export const KINDS = [
  { key: 'cacheRead', label: 'cache read', weight: 0.1 },
  { key: 'cacheWrite', label: 'cache write', weight: 2 },
  { key: 'output', label: 'output', weight: 5 },
  { key: 'input', label: 'input', weight: 1 },
] as const satisfies readonly { key: keyof Tokens; label: string; weight: number }[]

// One color per kind, in KINDS order: the Cove categorical palette.
export const KIND_COLORS = ['#2a78d6', '#eb6834', '#1baf7a', '#eda100'] as const
const KIND_COLORS_DARK = ['#3987e5', '#d95926', '#199e70', '#c98500'] as const

export type Part = { label: string; tokens: number; usd: number }

// The session's real dollars split across token types by price weight, so the parts add up to `spent` exactly.
// shortcut: advisor calls are not in the token counts but their dollars may be in `spent`, so they get spread over the four kinds.
// Whole cents, largest remainder first, so the legend's dollars add up to the cost cell to the cent.
export function breakdown(t: Tokens, spent: number): Part[] {
  const weighted = KINDS.reduce((sum, k) => sum + t[k.key] * k.weight, 0)
  const exact = KINDS.map(k => (weighted > 0 ? (Math.round(spent * 100) * t[k.key] * k.weight) / weighted : 0))
  const cents = exact.map(Math.floor)
  let left = (weighted > 0 ? Math.round(spent * 100) : 0) - cents.reduce((a, b) => a + b, 0)
  for (const i of exact.map((v, i) => [v - Math.floor(v), i] as const).sort((a, b) => b[0] - a[0]).map(([, i]) => i)) {
    if (left-- <= 0) break
    cents[i] = (cents[i] ?? 0) + 1
  }
  return KINDS.map((k, i) => ({ label: k.label, tokens: t[k.key], usd: (cents[i] ?? 0) / 100 }))
}

export const legendText = (p: Part) => `${p.label} $${p.usd.toFixed(2)} · ${fmtTokens(p.tokens)}`

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const fit = (s: string, max: number) => (s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s)

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif"
// The image cannot read the app's theme, so it follows the system's.
// shortcut: an app theme that differs from the system theme gets the wrong text color; pass the theme in if that bites.
const KIND_STYLE = KIND_COLORS.map((c, i) => `.k${i}{fill:${c}}`).join('')
const KIND_STYLE_DARK = KIND_COLORS_DARK.map((c, i) => `.k${i}{fill:${c}}`).join('')
const STYLE = `.l,.s{fill:#87867f;font:12px ${FONT}}.v{fill:#1f1e1d;font:600 16px ${FONT}}.d{stroke:#1f1e1d;stroke-opacity:.12}.b{fill:#87867f}.warning{fill:#a86400}.success{fill:#2e7d32}.error{fill:#c62828}${KIND_STYLE}@media (prefers-color-scheme:dark){.v{fill:#ecebe6}.d{stroke:#fff;stroke-opacity:.14}.warning{fill:#e3a03d}.success{fill:#6abf69}.error{fill:#ef6a5a}${KIND_STYLE_DARK}}`

// The details row as one SVG for surfaces that draw it: real 1px dividers and exact columns.
// legend: one entry per kind, in KINDS order, drawn under its own divider.
export function metricsSvg(cols: Col[], turnCosts: number[], width = 720, legend: string[] = []): string {
  const hasSplit = cols.some(c => c.split)
  const rowH = hasSplit ? 72 : 64
  const height = legend.length > 0 ? rowH + 30 : rowH
  const subY = hasSplit ? 68 : 61
  const colW = width / Math.max(1, cols.length)
  const max = Math.max(...turnCosts, 0)
  let body = `<line class="d" x1="0" y1="0.5" x2="${width}" y2="0.5"/>`
  cols.forEach((c, i) => {
    const x = i * colW + (i === 0 ? 0 : 12)
    const tone = c.tone ? ` ${c.tone}` : ''
    if (i > 0) body += `<line class="d" x1="${i * colW}" y1="14" x2="${i * colW}" y2="${rowH - 2}"/>`
    body += `<text class="l" x="${x}" y="24">${esc(c.label)}</text>`
    body += `<text class="v${tone}" x="${x}" y="44">${esc(fit(c.value, Math.floor((colW - 16) / 9)))}</text>`
    if (c.split) {
      const barW = colW - 28
      let at = x
      c.split.forEach((f, k) => {
        const w = f * barW
        if (w > 0) body += `<rect class="k${k}" x="${at.toFixed(1)}" y="50" width="${w.toFixed(1)}" height="5"/>`
        at += w
      })
    }
    if (c.sub) body += `<text class="s${c.tone === 'warning' ? tone : ''}" x="${x}" y="${subY}">${esc(fit(c.sub, Math.floor((colW - 16) / 6.2)))}</text>`
    if (c.key === 'cost' && turnCosts.length > 1 && max > 0) {
      const bars = turnCosts.slice(-10)
      const x0 = (i + 1) * colW - 16 - bars.length * 5
      bars.forEach((v, j) => {
        const h = Math.max(1, Math.round((v / max) * 16))
        body += `<rect class="b" x="${x0 + j * 5}" y="${44 - h}" width="3" height="${h}" rx="1"/>`
      })
    }
  })
  if (legend.length > 0) {
    const itemW = width / legend.length
    body += `<line class="d" x1="0" y1="${rowH + 0.5}" x2="${width}" y2="${rowH + 0.5}"/>`
    legend.forEach((text, k) => {
      const x = k * itemW
      body += `<rect class="k${k}" x="${x}" y="${rowH + 13}" width="10" height="10" rx="2"/>`
      body += `<text class="s" x="${x + 15}" y="${rowH + 22}">${esc(fit(text, Math.floor((itemW - 20) / 5.6)))}</text>`
    })
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><style>${STYLE}</style>${body}</svg>`
}

export const NO_TOKENS: Tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }

export const addTokens = (t: Tokens, u: Usage): Tokens => ({
  input: t.input + u.input_tokens,
  output: t.output + u.output_tokens,
  cacheRead: t.cacheRead + u.cache_read_input_tokens,
  cacheWrite: t.cacheWrite + u.cache_creation_input_tokens,
})

export const totalTokens = (t: Tokens) => t.input + t.output + t.cacheRead + t.cacheWrite

export const stamp = (ms: number) => {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

export const testsLabel = (t: Band['tests']) =>
  t.state === 'pass' ? `${t.passed ?? ''} passed`.trim() : t.state === 'fail' ? `${t.failed ?? ''} failed`.trim() : t.state === 'stale' ? 'stale' : t.label ?? 'not run'

function savedTests(label: string): Band['tests'] {
  if (label === 'stale') return { state: 'stale' }
  if (/^(?:\d+ )?passed$/.test(label)) return { state: 'pass', ...testCounts(label) }
  if (/^(?:\d+ )?failed$/.test(label)) return { state: 'fail', ...testCounts(label) }
  return { state: 'none', label }
}

// Claude Code writes the session's sidebar name into its transcript on every rename.
export const TITLE_RECORD = '"type":"custom-title"'
// grep -o pattern for the model of every reply in a transcript.
export const MODEL_PATTERN = '"model":"claude-[^"]*"'

// The model that wrote most replies, from grep -o lines like "model":"claude-opus-5-5". Empty when none.
export function mainModel(grepOut: string): string {
  const count = new Map<string, number>()
  for (const m of grepOut.matchAll(/"model":"(claude-[^"]+)"/g)) count.set(m[1], (count.get(m[1]) ?? 0) + 1)
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? ''
}

// The newest sidebar name in transcript lines, or undefined when the session has none.
export function sessionTitle(jsonl: string): string | undefined {
  for (const line of jsonl.split('\n').reverse()) {
    if (!line.includes(TITLE_RECORD)) continue
    try {
      const r = JSON.parse(line) as { type?: unknown; customTitle?: unknown }
      if (r.type !== 'custom-title') continue
      const title = typeof r.customTitle === 'string' ? r.customTitle.trim() : ''
      return title === '' ? undefined : title.slice(0, 60)
    } catch {
      continue
    }
  }
  return undefined
}

// One session (one task) as it is exported, copied and sent.
export type Snapshot = {
  key: string
  started: string
  project: string
  name: string
  session: string
  level: string
  model: string
  cost: number
  lastTurn: number | null
  turns: number
  agentMs: number
  tokens: Tokens
  reuse: number | null
  reused: number
  created: number
  callersOpen: number
  tests: string
}

// A task's row in the ledger: the session and when it started (a /clear starts a new one).
export const taskKey = (session: string, startedAt: number) => `${session}-${startedAt}`

export const legacyTaskKey = (key: string) => {
  const at = key.lastIndexOf('-')
  return at < 0 ? key : key.slice(0, Math.min(at, 8)) + key.slice(at)
}

// A band that starts again mid-session (a reload, an update, a second copy) picks up the session's
// row, so what only the band counts (tokens, agent time, the name) goes on instead of starting at zero.
// shortcut: the ledger keeps only the token total and output, so a resumed band books the rest as input.
export function resume(b: Band, csv: string, key: string): Band {
  const [head, ...rows] = parseCsv(csv)
  if (!head) return b
  const keyColumn = head.indexOf('key')
  const legacy = legacyTaskKey(key)
  const row = rows.find(r => r[keyColumn] === key) ?? rows.find(r => r[keyColumn] === legacy)
  if (!row) return b
  const at = (col: string) => row[head.indexOf(col)] ?? ''
  const turns = Number(at('turns')), spent = Number(at('cost_usd'))
  const total = Number(at('tokens_total')) || 0
  const output = Number(at('tokens_output')) || 0
  const pickedUp = b.turns === 0 || turns > b.turns
  const workerMs = (b.workers ?? []).reduce((ms, w) => ms + Math.round(w.agentMinutes * 60000), 0)
  const savedMinutes = Number(at('agent_minutes')) || 0
  const metadata = pickedUp ? csvColumns.filter(field => head.includes(field) && !snapshotFields.has(field)) : []
  return {
    ...b,
    ledgerKey: row[keyColumn],
    ...(pickedUp ? { restoredRow: Object.fromEntries(metadata.map(field => [field, at(field)])) } : {}),
    turns: Number.isSafeInteger(turns) ? Math.max(b.turns, turns) : b.turns,
    spent: Number.isFinite(spent) ? Math.max(b.spent, spent) : b.spent,
    tests: pickedUp && b.tests.state === 'none' && head.includes('tests') ? savedTests(at('tests')) : b.tests,
    model: b.model || at('model'),
    name: b.name || at('name'),
    // The CSV rounds the session to tenths of a minute. Its workers keep exact durations.
    busyMs: Math.max(b.busyMs, Math.round(savedMinutes * 60000), Number((workerMs / 60000).toFixed(1)) <= savedMinutes ? workerMs : 0),
    tokens: total > totalTokens(b.tokens) ? { input: total - output, output, cacheRead: 0, cacheWrite: 0 } : b.tokens,
  }
}

export function snapshot(b: Band, startedAt: number): Snapshot {
  return {
    key: taskKey(b.session, startedAt),
    started: stamp(startedAt),
    project: b.project,
    name: b.name,
    session: b.session,
    level: b.level,
    model: b.model,
    // The session's cost as /cost totals it, since its start or the last /clear.
    cost: +b.spent.toFixed(4),
    lastTurn: b.turnCosts[b.turnCosts.length - 1] ?? null,
    turns: b.turns,
    agentMs: b.busyMs,
    tokens: b.tokens,
    reuse: b.restoredRow ? (b.restoredRow.reuse_pct ? Number(b.restoredRow.reuse_pct) : null) : percent(b.reused.length, b.created.length) ?? null,
    reused: Number(b.restoredRow?.reused ?? b.reused.length),
    created: Number(b.restoredRow?.new ?? b.created.length),
    callersOpen: Number(b.restoredRow?.callers_open ?? b.openCallers.length),
    tests: testsLabel(b.tests),
  }
}

const per = (total: number, n: number) => (n > 0 ? total / n : 0)

export function markdown(s: Snapshot): string {
  const t = s.tokens
  const rows = [
    ['Project', s.project],
    ['Started', s.started],
    ['Model', s.model || '–'],
    ['Cost', `$${s.cost.toFixed(2)}${s.lastTurn === null ? '' : ` · last turn $${s.lastTurn.toFixed(2)}`} · ⌀ $${per(s.cost, s.turns).toFixed(2)} / turn`],
    ['Turns', `${s.turns}`],
    ['Agent time', `${elapsed(s.agentMs)} · ⌀ ${elapsed(per(s.agentMs, s.turns))} / turn`],
    ['Tokens', `${fmtTokens(totalTokens(t))} (input ${fmtTokens(t.input)}, output ${fmtTokens(t.output)}, cache read ${fmtTokens(t.cacheRead)}, cache write ${fmtTokens(t.cacheWrite)})`],
    ['Reuse', `${s.reuse === null ? '–' : `${s.reuse}%`} (${s.reused} used, ${s.created} new)`],
    ['Callers open', `${s.callersOpen}`],
    ['Tests', s.tests],
    ['ponytail level', s.level],
    ['Session', `\`${s.session}\``],
  ]
  const cell = (v: string) => v.replace(/\|/g, '\\|')
  return [`## ${cell(s.name || 'Untitled session')}`, '', '| | |', '|---|---|', ...rows.map(([k, v]) => `| ${k} | ${cell(v ?? '')} |`)].join('\n')
}

export const CSV_HEADER = 'key,started,project,name,cost_usd,turns,agent_minutes,tokens_total,tokens_output,reuse_pct,reused,new,callers_open,tests,level,model,import_usage'

const csvField = (v: string | number | null) => {
  const s = v === null ? '' : String(v)
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

const csvColumns = CSV_HEADER.split(',')
const snapshotFields = new Set(['key', 'project', 'turns', 'agent_minutes', 'tokens_total', 'tokens_output', 'tests', 'import_usage'])

// Keep saved metadata such as an unknown price until the first resumed main turn.
export const csvRow = (s: Snapshot, restored?: Record<string, string>) =>
  [s.key, s.started, s.project, s.name, s.cost.toFixed(2), s.turns, (s.agentMs / 60000).toFixed(1), totalTokens(s.tokens), s.tokens.output, s.reuse, s.reused, s.created, s.callersOpen, s.tests, s.level, s.model, null]
    .map((value, i) => csvField(restored && !snapshotFields.has(csvColumns[i]) ? restored[csvColumns[i]] ?? value : value))
    .join(',')

// shortcut: no share below 3 functions, where one new helper would read as "0% reuse"; tune the 3 if it shows too late.
export const percent = (reused: number, created: number) =>
  reused + created < 3 ? undefined : Math.round((reused / (reused + created)) * 100)

export type WebhookRequest = { url: string; init: { method: 'POST'; headers: Record<string, string>; body: string } }

// The token travels only over HTTPS; plain http is allowed for a board on this machine.
export function webhookRequest(url: string, token: string, sendNames: boolean, row: Snapshot): WebhookRequest | { refused: string } {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return { refused: 'webhook URL is not a URL' }
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
  if (target.protocol !== 'https:' && !(target.protocol === 'http:' && local)) return { refused: 'webhook needs https' }
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (token !== '') headers.authorization = `Bearer ${token}`
  // Existing webhook boards update tasks by their original short key.
  const body = JSON.stringify({ ...row, key: legacyTaskKey(row.key), name: sendNames ? row.name : '' })
  return { url: target.href, init: { method: 'POST', headers, body } }
}
