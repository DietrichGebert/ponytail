import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { boardHtml, tasksFrom } from './board'
import type { Band } from './types'
import type { Col } from './metrics'
import {
  CSV_HEADER,
  DEF_PATH_ENV,
  DEF_PATHS,
  GREP_DEFS,
  NO_TOKENS,
  addTokens,
  addedLines,
  callsIn,
  csvRow,
  defsIn,
  elapsed,
  fmtTokens,
  hits,
  iconSvg,
  inProject,
  isCode,
  isSource,
  isTestCommand,
  legacyTaskKey,
  mainModel,
  markdown,
  metricsSvg,
  MODEL_PATTERN,
  parseDefs,
  percent,
  resume,
  snapshot,
  sparkSvg,
  stamp,
  testCounts,
  sessionTitle,
  taskKey,
  testsLabel,
  TITLE_RECORD,
  totalTokens,
  webhookRequest,
} from './metrics'

const LEVELS = ['off', 'lite', 'full', 'ultra']
// cost, tokens, time, reuse, callers, tests
const MAX_COLS = 6
const EMPTY: Band = {
  level: 'off',
  model: '',
  cost: 0,
  spent: 0,
  turns: 0,
  turnCosts: [],
  tokens: NO_TOKENS,
  busyMs: 0,
  name: '',
  project: '',
  session: '',
  transcript: '',
  reused: [],
  created: [],
  removed: [],
  openCallers: [],
  tests: { state: 'none' },
  details: false,
  picking: false,
}
// The counters of one task: what a new session or /clear starts over.
const TASK = {
  workers: [],
  interactive: false,
  ledgerReadFailed: false,
  restoredRow: undefined,
  ledgerKey: undefined,
  spent: 0,
  turns: 0,
  turnCosts: [],
  tokens: NO_TOKENS,
  busyMs: 0,
  name: '',
  model: '',
  reused: [],
  created: [],
  removed: [],
  openCallers: [],
  tests: { state: 'none' as const },
}
const band = atom({ plugin: 'ponytail', key: 'band' } as const, EMPTY)
// State kept from an older version of the band lacks newer fields.
const load = async ($: EngineInterface): Promise<Band> => ({ ...EMPTY, ...(await read($, band)) })

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])]
const base = (path: string) => path.replace(/\/+$/, '').split('/').pop() ?? path

// Windows sets USERPROFILE, not HOME.
const home = async ($: EngineInterface) => (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
const claudeDir = async ($: EngineInterface) => (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${await home($)}/.claude`

// `/ponytail band` (the mode tracker) leaves "off" here to hide the band. Absent flag = shown.
async function bandHidden($: EngineInterface): Promise<boolean> {
  try {
    return (await $.fs.read(`${await claudeDir($)}/.ponytail-band`)).trim() === 'off'
  } catch {
    return false
  }
}

// The level ponytail's own hooks write. Absent flag = off.
// shortcut: the shared flag the statusline reads, so two sessions in different repos show the last switch; read the per-project flag if that matters.
async function readLevel($: EngineInterface): Promise<string> {
  const dir = await claudeDir($)
  try {
    const level = (await $.fs.read(`${dir}/.ponytail-active`)).trim()
    return LEVELS.includes(level) ? level : 'off'
  } catch {
    return 'off'
  }
}

// The same commands a person types, so ponytail's own skills and hooks stay the only logic.
const run = ($: EngineInterface, command: string, args = '') => $.command.run({ command, args })

type Options = { readonly [field: string]: unknown }

// The session's sidebar name. grep, because $.fs.read refuses files over 4 MiB and transcripts grow past that.
// shortcut: without grep (Windows) only a transcript under 4 MiB is read; findstr would lift that.
async function readTitle($: EngineInterface, transcript: string): Promise<string | undefined> {
  if (transcript === '') return undefined
  const grep = await $.process.run(['grep', '-F', TITLE_RECORD, transcript]).catch(() => undefined)
  const text = grep !== undefined && grep.exitCode <= 1 ? grep.stdout : await $.fs.read(transcript).catch(() => '')
  return sessionTitle(text)
}

// The model that wrote most of the session's replies, so the board can tell models apart.
async function readModel($: EngineInterface, transcript: string): Promise<string> {
  if (transcript === '') return ''
  const grep = await $.process.run(['grep', '-o', MODEL_PATTERN, transcript]).catch(() => undefined)
  return grep?.exitCode === 0 ? mainModel(grep.stdout) : ''
}

// Where Claude Code keeps the session's transcript: on managed, Team and Enterprise machines its cc-plugin-sec-default skips every classic.* hook, so no hook hands the path over.
// First the folder its rule names, then every project folder: it hashes names past 200 characters, and /cd, worktrees and /resume can put the file elsewhere.
// shortcut: with persistence off there is no file, so every turn checks every folder, read the path from the engine once it offers one.
async function findTranscript($: EngineInterface, session: string): Promise<string> {
  const projects = `${await claudeDir($)}/projects`
  const exists = (file: string) => $.fs.exists(file).catch(() => false)
  const root = await $.session.root().catch(() => '')
  const named = `${projects}/${root.replace(/[^a-zA-Z0-9]/g, '-')}/${session}.jsonl`
  if (root !== '' && (await exists(named))) return named
  const dirs = (await $.fs.list(projects).catch(() => [])).filter(d => d.kind === 'dir')
  // One at a time: thousands of checks in flight at once are slower than in turn.
  for (const dir of dirs) {
    const file = `${projects}/${dir.name}/${session}.jsonl`
    if (await exists(file)) return file
  }
  return ''
}

async function sessionTranscript($: EngineInterface, session: string, saved: string) {
  return base(saved) === `${session}.jsonl` && (await $.fs.exists(saved).catch(() => false))
    ? saved : findTranscript($, session)
}

// Where the task ledgers and the board live.
// shortcut: ~/.config only (XDG respected); Windows would want %APPDATA%.
async function ledgerDir($: EngineInterface) {
  return `${(await $.env.get('XDG_CONFIG_HOME')) ?? `${await home($)}/.config`}/ponytail/band`
}

const ledgerFile = (dir: string, project: string) => `${dir}/${project.replace(/[^\w.-]/g, '_')}.csv`
export function ledgerWriterPath(moduleUrl: string) {
  const { hostname, pathname } = new URL('./ledger.js', moduleUrl)
  const file = decodeURIComponent(pathname)
  return hostname ? `//${hostname}${file}` : file.replace(/^\/([A-Za-z]:)/, '$1')
}
const ledgerWriter = ledgerWriterPath(import.meta.url)

// After every turn: the task's row in a CSV per project, and the same row to a webhook if one is set.
async function record($: EngineInterface, b: Band, options: Options, send: (post: () => Promise<void>) => void, turnDurationMs?: number, agentId?: string) {
  const current = await load($)
  if (current.session !== b.session || (current.ledgerReadFailed && options.ledger !== false)) return
  const startedAt = (await $.session.usage()).startedAt
  const row = snapshot(b, startedAt)
  // Failed health probes can run every minute without ever reaching a model.
  const hasUsage = b.spent !== 0 || totalTokens(b.tokens) !== 0
  const saveLedger = hasUsage && options.ledger !== false && b.project !== ''
  let boardWarning: string | undefined
  if (saveLedger) {
    const dir = await ledgerDir($)
    const file = ledgerFile(dir, b.project)
    // The engine's fs has no exclusive create. The shared Node writer takes the same
    // lock as the other band adapters and replaces the ledger atomically.
    const transcript = agentId && b.ledgerKey ? await sessionTranscript($, b.session, b.transcript) : b.transcript
    const stdin = JSON.stringify({
      file, header: CSV_HEADER, key: row.key, legacyKey: legacyTaskKey(row.key), restoredKey: current.ledgerKey ?? null,
      row: csvRow(row, agentId ? b.restoredRow : undefined), transcript, turnDurationMs, agentId,
      workers: b.workers, interactive: b.interactive, projects: `${await claudeDir($)}/projects`,
    })
    const written = await $.process.run(['node', ledgerWriter], { stdin })
    if (written.exitCode !== 0) throw new Error(written.stderr || 'ledger writer failed')
    if (current.ledgerKey !== row.key || (transcript && !current.transcript)) {
      await update($, band, current => current.session === b.session
        ? { ...current, ledgerKey: row.key, transcript: current.transcript || transcript } : current)
    }
    // The board is a plain file a refresh rereads, so it is rebuilt with every row.
    try {
      await writeBoard($, dir)
    } catch {
      boardWarning = 'ponytail band: could not write the board'
    }
  }
  const url = typeof options.webhookUrl === 'string' ? options.webhookUrl.trim() : ''
  // Report this turn's result before sending. A late successful webhook must not clear a newer warning.
  if (saveLedger || url !== '') await $.ui.status(boardWarning)
  if (url !== '') {
    const token = typeof options.webhookToken === 'string' ? options.webhookToken.trim() : ''
    const request = webhookRequest(url, token, options.sendNames === true, row)
    if ('refused' in request) {
      $.ui.status(`ponytail band: ${request.refused}`)
      return
    }
    send(async () => {
      const response = await $.http.fetch(request.url, request.init).catch(() => undefined)
      if (!response) await $.ui.status('ponytail band: webhook unreachable')
      else if (!response.ok) await $.ui.status(`ponytail band: webhook answered ${response.status}`)
    })
  }
}

// Builds board.html from every project's ledger.
async function writeBoard($: EngineInterface, dir: string) {
  const entries = await $.fs.list(dir).catch(async error => {
    if (await $.fs.exists(dir)) throw error
    return [] // Opening the board before the first recorded session.
  })
  const names = entries.filter(f => f.kind === 'file' && f.name.endsWith('.csv')).map(f => f.name).sort()
  const texts = await Promise.all(names.map(name => $.fs.read(`${dir}/${name}`)))
  const file = `${dir}/board.html`
  const metadata = await $.fs.read(`${dir}/board-threads.json`).catch(() => '')
  await $.fs.write(file, boardHtml(texts.flatMap(tasksFrom), await $.clock.now(), metadata))
  return file
}

// Builds the board fresh and opens it in the browser.
async function openBoard($: EngineInterface) {
  const dir = await ledgerDir($)
  const stdin = JSON.stringify({ indexThreads: true, dir, projects: `${await claudeDir($)}/projects` })
  const indexed = await $.process.run(['node', ledgerWriter], { stdin }).catch(() => undefined)
  if (indexed?.exitCode !== 0) await $.ui.status('ponytail band: could not refresh thread details')
  const file = await writeBoard($, dir)
  const windows = (await $.env.get('OS')) === 'Windows_NT'
  const mac = !windows && (await $.process.run(['uname'])).stdout.trim() === 'Darwin'
  await $.process.run(windows ? ['cmd', '/c', 'start', '', file] : [mac ? 'open' : 'xdg-open', file])
}

async function taskToResume($: EngineInterface, dir: string, project: string, key: string, claimLegacy: boolean) {
  const file = ledgerFile(dir, project)
  const legacyKey = legacyTaskKey(key)
  const csv = await $.fs.read(file).catch(() => undefined)
  if (claimLegacy) {
    // Even the same filename can now belong to a renamed project ("my app" and "my_app").
    const local = csv === undefined ? await $.fs.exists(file) : [key, legacyKey].some(k => csv.includes(k.replace(/"/g, '""')))
    if (!local && !await $.fs.list(dir)
      .then(entries => entries.some(e => e.kind === 'file' && e.name.endsWith('.csv') && `${dir}/${e.name}` !== file))
      .catch(() => $.fs.exists(dir))) return { csv: '' }
  } else if (csv !== undefined || !await $.fs.exists(file)) return { csv: csv ?? '' }
  const stdin = JSON.stringify({ read: true, file, key, legacyKey, claimLegacy, ...(claimLegacy ? { project, projects: `${await claudeDir($)}/projects` } : {}) })
  const found = await $.process.run(['node', ledgerWriter], { stdin })
  if (found.exitCode !== 0) throw new Error(found.stderr || 'could not read the task ledger')
  if (!claimLegacy) return { csv: found.stdout }
  const restored = JSON.parse(found.stdout) as { csv: string; changed: boolean; workers?: Band['workers'] }
  if (restored.changed) {
    await writeBoard($, dir).catch(() => $.ui.status('ponytail band: could not write the board'))
  }
  return restored
}

// Sets the band up for a session (level, project, task row, cost baseline); returns the definitions that exist now.
async function start($: EngineInterface, options: Options): Promise<Map<string, string>> {
  const grep = await $.process.run(
    ['git', 'grep', '-I', '--untracked', '-nE', GREP_DEFS, '--', ...DEF_PATHS],
    { env: DEF_PATH_ENV },
  ).catch(() => undefined)
  const level = await readLevel($)
  const details = (await $.store.get('details')) === true
  const repo = await $.session.repo().catch(() => null)
  const root = repo?.root ?? (await $.session.cwd())
  const project = base(root) || root
  const session = await $.session.id()
  // The cost so far is the baseline for the last turn's own cost.
  const usage = await $.session.usage().catch(() => undefined)
  const key = usage ? taskKey(session, usage.startedAt) : ''
  let csv = '', ledgerReadFailed = false
  let workers: Band['workers'] = []
  try {
    if (!usage) throw new Error('session start time unavailable')
    const restored = await taskToResume($, await ledgerDir($), project, key, options.ledger !== false)
    csv = restored.csv
    if ('workers' in restored && Array.isArray(restored.workers)) {
      workers = restored.workers.filter(w => typeof w?.id === 'string' && typeof w.started === 'string'
        && [w.turns, w.tokens, w.agentMinutes].every(n => Number.isFinite(n) && n >= 0))
    }
  } catch (error) {
    ledgerReadFailed = options.ledger !== false
    if (ledgerReadFailed) await $.ui.status(`ponytail band: could not restore the task ledger. Reopen the session to retry. ${String(error)}`)
  }
  await update($, band, b => resume({
    ...EMPTY, ...b, level, details, project, session, ledgerReadFailed, cost: usage?.cost?.usd ?? b.cost,
    workers: b.session === session && b.workers?.length ? b.workers : workers,
    interactive: b.session === session && b.interactive,
    restoredRow: b.ledgerKey === key ? b.restoredRow : undefined, ledgerKey: undefined,
  }, csv, key))
  return grep?.exitCode === 0 ? parseDefs(grep.stdout) : new Map()
}

export const register: Register = (on, options) => {
  // Definitions that existed when the session started: what new code can reuse.
  let known = new Map<string, string>()

  // Keep each completed turn with its own snapshot, even when two saves overlap.
  let pendingSave = Promise.resolve()
  const save = (write: () => Promise<void>) => {
    pendingSave = pendingSave.then(write, write)
    return pendingSave
  }

  // A slow receiver must apply snapshots in order without holding up local saves or turns.
  let pendingPost = Promise.resolve()
  const send = (post: () => Promise<void>) => {
    pendingPost = pendingPost.then(post, post).catch(() => {})
  }

  on('session.start', async ($, e, next) => {
    known = await start($, options)
    return next(e)
  }).catch(($, e, next) => next(e))

  // /clear, /resume and /branch go on under another session id with an empty band and no session.start, so the band
  // showed "off" until the first turn ended. Set it up again once one of them has moved the session.
  // Only these commands: the engine labels a command's output with every plugin its hook chain ran through, so a hook on
  // every command printed "ponytail+<plugin>:" before other plugins' commands.
  // shortcut: after /clear, ponytail-activate.js may reset the flag to the default level after this, so a level switched
  // before /clear can show until the first turn ends; a session skips a plugin's classic.SessionStart hook, the one later point.
  on('command.run', { command: ['clear', 'resume', 'branch'] }, async ($, e, next) => {
    const session = await $.session.id()
    const result = await next(e)
    if ((await $.session.id()) !== session) known = await start($, options).catch(() => known)
    return result
  }).catch(($, e, next) => next(e))

  // /clear starts a new task: the counters start over, the cost baseline stays.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') await update($, band, b => ({ ...EMPTY, ...b, ...TASK }))
    return next(e)
  }).catch(($, e, next) => next(e))

  // The first prompt names the task until the session has a sidebar name.
  on('prompt.submit', async ($, e, next) => {
    const text = e.text.trim()
    if (e.origin.kind !== 'plugin' && text !== '' && !text.startsWith('/')) {
      const name = (text.split('\n')[0] ?? '').slice(0, 60)
      await update($, band, b => ({
        ...EMPTY, ...b, name: b.name || name, interactive: b.interactive || e.origin.kind === 'composer',
      }))
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    if (e.tool === 'Bash') {
      const ran = await next(e)
      if (ran.deny === undefined && isTestCommand(e.command)) {
        const tests = { state: ran.isError ? ('fail' as const) : ('pass' as const), ...testCounts(ran.text ?? '') }
        await update($, band, b => ({ ...b, tests }))
      }
      return ran
    }

    if (e.tool !== 'Edit' && e.tool !== 'Write') return next(e)

    const file = e.file_path
    // A scratch script outside the project is never reused or called by it (#1300).
    const repo = await $.session.repo().catch(() => null)
    if (!inProject(file, repo?.root ?? (await $.session.cwd()))) return next(e)
    const before = e.tool === 'Write' ? await $.fs.read(file).catch(() => '') : e.old_string
    const after = e.tool === 'Write' ? e.content : e.new_string
    const ran = await next(e)
    if (ran.deny !== undefined || ran.isError) return ran

    const oldDefs = defsIn(file, before)
    const newDefs = defsIn(file, after)
    const created = isSource(file) ? newDefs.filter(n => !oldDefs.includes(n)) : []
    const removed = oldDefs.filter(n => !newDefs.includes(n))
    const reused = isSource(file) ? callsIn(addedLines(before, after), known, newDefs) : []

    await update($, band, b => ({
      ...b,
      reused: union(b.reused, reused),
      created: union(b.created, created),
      removed: union(b.removed, removed),
      tests: isCode(file) && b.tests.state !== 'none' ? { ...b.tests, state: 'stale' as const } : b.tests,
    }))

    return ran
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const used = e.usage
    if (e.agentId !== undefined) {
      // Subagents add work even in parallel. Their cost is already in the session total.
      const durationMs = e.durationMs || 0, agentId = e.agentId
      if (used || durationMs) {
        const started = stamp(await $.clock.now() - durationMs)
        const b = await update($, band, b => {
          const workers = b.workers?.slice() ?? []
          const i = workers.findIndex(w => w.id === agentId)
          const prior = workers[i]
          workers[i < 0 ? workers.length : i] = {
            id: agentId, started: prior?.started ?? started, turns: (prior?.turns ?? 0) + 1,
            tokens: (prior?.tokens ?? 0) + (used ? totalTokens(addTokens(NO_TOKENS, used)) : 0),
            agentMinutes: (prior?.agentMinutes ?? 0) + durationMs / 60000,
          }
          return {
            ...EMPTY, ...b, workers,
            tokens: used ? addTokens(b.tokens ?? NO_TOKENS, used) : (b.tokens ?? NO_TOKENS),
            busyMs: (b.busyMs ?? 0) + durationMs,
          }
        })
        if ((b.ledgerKey || b.turns > 0) && (options.ledger !== false || options.webhookUrl)) {
          await save(() => record($, b, options, send, e.durationMs, e.agentId))
            .catch(() => $.ui.status('ponytail band: could not write the task ledger. Reopen the session to retry.'))
        }
      }
      return next(e)
    }

    const usage = await $.session.usage()
    const turns = await $.session.turns()
    const level = await readLevel($)
    const { removed, transcript: saved } = await load($)
    const session = await $.session.id()
    // Here, not at start: the first turn writes the file, and a new id (/clear, /resume) or a move (/cd, a worktree) changes it.
    const transcript = await sessionTranscript($, session, saved)
    const title = await readTitle($, transcript)
    const model = await readModel($, transcript)

    // A removed or renamed definition that is not defined again but still called somewhere.
    // shortcut: name match with git grep, so a same-named call in another module counts too.
    const stillRemoved: string[] = []
    const open: string[] = []
    for (const name of removed) {
      const grep = await $.process.run(['git', 'grep', '-I', '--untracked', '-nw', '-e', name]).catch(() => undefined)
      const rows = hits(grep?.stdout ?? '')
      if (rows.some(r => defsIn(r.file, r.text.trimStart()).includes(name))) continue
      const call = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}\\s*\\(`)
      const refs = rows.filter(r => call.test(r.text)).map(r => `${r.file}:${r.line}`)
      if (refs.length > 0) {
        stillRemoved.push(name)
        open.push(...refs)
      }
    }

    const b = await update($, band, x => {
      const b = { ...EMPTY, ...x }
      const cost = usage.cost?.usd ?? b.cost
      // A cost below the baseline means the engine started its ledger over.
      const turn = cost >= b.cost ? cost - b.cost : cost
      return {
        ...b,
        level,
        restoredRow: undefined,
        transcript,
        cost,
        // Cost and turns are the session's own totals, so a reload or a second band never starts them over.
        spent: usage.cost?.usd ?? b.spent + turn,
        turns,
        turnCosts: [...b.turnCosts, turn].slice(-20),
        tokens: used ? addTokens(b.tokens, used) : b.tokens,
        busyMs: b.busyMs + e.durationMs,
        name: title ?? b.name,
        model: model || b.model,
        removed: stillRemoved,
        openCallers: open,
      }
    })
    await save(() => record($, b, options, send, e.durationMs))
      .catch(() => $.ui.status('ponytail band: could not write the task ledger. Reopen the session to retry.'))

    return next(e)
  }).catch(($, e, next) => next(e))

  // The desktop icon pressed last: it has no card until the focus leaves the band, or every redraw would open it again.
  let pressed: string | undefined
  let wasFocused = false

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await bandHidden($))) return next(e)
    // Other mods share this slot: draw theirs below ours instead of replacing it.
    // next(e) rejects only when nothing answers beneath (the test harness): the band still draws.
    const drawn = await next(e).catch(() => undefined)
    // Claude Code's own node draws nothing here, but stacked under the band the desktop still puts a gap before it.
    const below = drawn?.type === 'engine' ? undefined : drawn

    const b = await load($)
    const now = await $.clock.now()
    const startedAt = (await $.session.usage().catch(() => undefined))?.startedAt ?? now
    const reuse = percent(b.reused.length, b.created.length)
    const avg = b.turns > 0 ? b.spent / b.turns : 0
    const last = b.turnCosts[b.turnCosts.length - 1]

    const setLevel = async (level: string) => {
      await update($, band, x => ({ ...x, level, picking: false }))
      // Picking the current level is the way to close the picker without spending a turn.
      if (!b.picking || level !== b.level) await run($, 'ponytail:ponytail', level)
    }
    const toggle = async () => {
      await update($, band, x => ({ ...x, details: !x.details, picking: false }))
      await $.store.set('details', !b.details)
    }
    const review = () => run($, 'ponytail:ponytail-review')
    const audit = () => run($, 'ponytail:ponytail-audit')
    const board = () => openBoard($).catch(() => $.ui.toast('ponytail band: could not open the board'))
    const copy = async () => {
      const done = await $.ui.copy({ text: markdown(snapshot(await load($), startedAt)), surface: e.surface })
      $.ui.toast(done.isCopied ? 'Task copied as Markdown' : `Copy failed: ${done.reason}`)
    }

    const { Box, Text, Button } = $.ui.resolve(e)
    // bodyColumns counts terminal cells; a graphical surface draws Buttons wider than their cells, so a row sized to it wraps there.
    const width = e.surface === 'terminal' ? e.props.bodyColumns : undefined
    const stack =(mine: NonNullable<typeof drawn>) => (below ? <Box flexDirection="column">{mine}{below}</Box> : mine)

    const testsText =
      b.tests.state === 'pass'
        ? `✓ ${b.tests.passed ?? ''} tests`
        : b.tests.state === 'fail'
          ? `✗ ${b.tests.failed ?? ''} failed`
          : b.tests.state === 'stale'
            ? 'no test since change'
            : ''
    const testsColor = b.tests.state === 'pass' ? 'success' : b.tests.state === 'fail' ? 'error' : undefined
    const hasOpen = b.openCallers.length > 0

    if (!b.details && e.surface !== 'desktop') {
      return stack(
        <Box flexDirection="row" alignItems="center" gap={2} width={width}>
          {/* A click opens the four levels: one click, one turn, no stops on levels nobody wanted. */}
          <Button key="level" plain onPress={toggle}>
            <Text color={b.level === 'off' ? 'inactive' : 'suggestion'}>●</Text> {b.level}
          </Button>
          <Text>${b.spent.toFixed(2)}</Text>
          {last !== undefined && <Text dimColor>last ${last.toFixed(2)}</Text>}
          <Text dimColor>{elapsed(b.busyMs)}</Text>
          {reuse !== undefined && <Text>{reuse}% reuse</Text>}
          {hasOpen && <Text color="warning">⚠ {b.openCallers.length} callers open</Text>}
          {testsText !== '' && (
            <Text color={testsColor} dimColor={b.tests.state === 'stale'}>
              {testsText}
            </Text>
          )}
          <Box flexGrow={1} />
          <Button key="review" plain label="Review" onPress={review} />
          <Button key="audit" plain label="Audit" onPress={audit} />
          <Button key="board" plain label="Board" onPress={board} />
          <Button key="details" plain label="Details" onPress={toggle} />
        </Box>
      )
    }

    // Only columns that say something; callers and tests appear once there is something to report.
    const cols: Col[] = [
      { key: 'cost', label: 'cost', value: `$${b.spent.toFixed(2)}`, sub: last === undefined ? '' : `last $${last.toFixed(2)} · ⌀ $${avg.toFixed(2)}` },
      { key: 'tokens', label: 'tokens', value: fmtTokens(totalTokens(b.tokens)), sub: `${b.turns} ${b.turns === 1 ? 'turn' : 'turns'}` },
      { key: 'time', label: 'agent time', value: elapsed(b.busyMs), sub: b.turns > 0 ? `⌀ ${elapsed(b.busyMs / b.turns)} / turn` : '' },
    ]
    if (reuse !== undefined) cols.push({ key: 'reuse', label: 'reuse', value: `${reuse}%`, sub: '' })
    if (hasOpen) {
      cols.push({ key: 'callers', label: 'callers', value: `${b.openCallers.length} open`, sub: b.openCallers.slice(0, 2).join(', '), tone: 'warning' })
    }
    if (b.tests.state !== 'none') {
      cols.push({
        key: 'tests',
        label: 'tests',
        value: testsLabel(b.tests),
        sub: b.tests.state === 'pass' ? 'after last change' : b.tests.state === 'fail' ? 'last run' : 'code changed since',
        tone: b.tests.state === 'pass' ? 'success' : b.tests.state === 'fail' ? 'error' : undefined,
      })
    }

    let metrics = (
      <Box flexDirection="column">
        <Text dimColor wrap="truncate-end">
          {'─'.repeat(e.props.bodyColumns)}
        </Text>
        <Box flexDirection="row" gap={2}>
          {cols.map(c => (
            // Off the terminal the columns share the row; a width in cells would leave most of it empty and cut the text.
            <Box key={c.key} flexDirection="column" {...(width === undefined ? { flexGrow: 1 } : { width: Math.max(10, Math.floor(width / cols.length) - 2) })}>
              <Text dimColor>{c.label}</Text>
              <Text bold color={c.tone}>
                {c.value}
              </Text>
              <Text dimColor wrap="truncate-end">
                {c.sub}
              </Text>
            </Box>
          ))}
        </Box>
      </Box>
    )
    const levels = LEVELS.map(level => (
      <Button
        key={`level-${level}`}
        label={level}
        {...(level === b.level ? { variant: 'primary' as const } : { plain: true as const, dimColor: true })}
        onPress={() => setLevel(level)}
      />
    ))
    // The desktop reopens a card by its number in the tree, not its key, so every view draws as many keyed boxes before the icons.
    const spacers = (n: number) => Array.from({ length: n }, (_, i) => <Box key={`spacer-${i}`} display="none" />)
    let actions = (
      <>
        <Button key="copy" plain label="Copy" onPress={copy} />
        <Button key="review" plain label="Review" onPress={review} />
        <Button key="audit" plain label="Audit" onPress={audit} />
        <Button key="board" plain label="Board" onPress={board} />
        <Button key="details" plain label="Compact" onPress={toggle} />
      </>
    )
    if (e.surface === 'desktop') {
      const { Svg } = $.ui.resolve(e)
      if (wasFocused && !e.props.isFocused) pressed = undefined
      wasFocused = e.props.isFocused === true
      // The desktop lifts a hover card out of the band, so it shows whole above the row.
      // shortcut: a clicked number keeps its card until the focus moves on; fix it once the desktop names the focused element.
      const tip = (key: string, shown: typeof metrics, card: typeof metrics) => (
        <Box key={`tip-${key}`} flexShrink={0}>
          {shown}
          {key === pressed ? undefined : <Box position="absolute" bottom={1} display="none" hover={{ display: 'flex' }}>{card}</Box>}
        </Box>
      )
      const icon = (key: string, name: Parameters<typeof iconSvg>[0], label: string, hint: string, onPress: () => unknown) =>
        tip(
          key,
          <Button key={key} plain label={label} onPress={() => { pressed = key; return onPress() }}><Svg source={iconSvg(name)} alt="" /></Button>,
          <Text>{hint}</Text>,
        )
      actions = (
        <Box flexDirection="row" alignItems="center" gap={1} flexShrink={0}>
          {icon('review', 'review', 'Review', 'Review this change · starts a turn', review)}
          {icon('audit', 'audit', 'Audit', 'Audit the whole repo · starts a turn', audit)}
          <Svg source={iconSvg('divider')} alt="" />
          {icon('copy', 'copy', 'Copy', 'Copy this task as Markdown', copy)}
          {icon('board', 'board', 'Board', 'Open the board in your browser', board)}
          {b.details ? icon('details', 'minimize', 'Minimize', 'Minimize', toggle) : icon('details', 'expand', 'Expand', 'Expand', toggle)}
        </Box>
      )

      if (!b.details) {
        const spark = sparkSvg(b.turnCosts)
        // What needs attention comes right after the cost, so a narrow window drops it last.
        const stats = [...cols.slice(0, 1), ...cols.slice(1).filter(c => c.tone), ...cols.slice(1).filter(c => !c.tone)]
        return stack(
          <Box flexDirection="row" alignItems="center" gap={2}>
            {b.picking ? (
              <Box key="tip-level" flexDirection="row" alignItems="center" gap={1} flexShrink={0}>{levels}</Box>
            ) : (
              tip('level', <Button key="level" onPress={() => update($, band, x => ({ ...x, picking: true }))}>{b.level} <Text dimColor>▾</Text></Button>, <Text>Ponytail level</Text>)
            )}
            {/* One line high and wrapping: a value that does not fit drops out whole instead of being cut. */}
            <Box flexDirection="row" flexGrow={1} flexWrap="wrap" height={1} overflow="hidden" columnGap={2}>
              {stats.map(c =>
                tip(
                  c.key,
                  <Text bold={c.key === 'cost'} color={c.tone} dimColor={c.key !== 'cost' && !c.tone}>
                    {c.key === 'cost' || c.key === 'time' || (c.key === 'tests' && c.tone) ? c.value : `${c.value} ${c.label}`}
                  </Text>,
                  <Box flexDirection="row" alignItems="center" gap={1}>
                    {c.key === 'cost' && spark !== '' && <Svg source={spark} alt="Cost of the last turns" />}
                    <Text>{[c.label, c.sub].filter(Boolean).join(' · ')}</Text>
                  </Box>,
                ),
              )}
              {spacers(MAX_COLS - stats.length)}
            </Box>
            {actions}
          </Box>
        )
      }

      // Text glyphs make broken lines in the desktop's proportional font; an SVG draws real ones.
      metrics = <Svg source={metricsSvg(cols, b.turnCosts)} alt={cols.map(c => `${c.label} ${c.value}`).join(', ')} />
    }

    return stack(
      // The desktop's SVG draws its own line at the top, which would touch the buttons without the gap.
      <Box flexDirection="column" width={width} gap={e.surface === 'desktop' ? 1 : 0}>
        <Box flexDirection="row" alignItems="center" gap={1}>
          {levels}
          {e.surface === 'desktop' ? spacers(1 + MAX_COLS) : undefined}
          <Box flexGrow={1} />
          {actions}
        </Box>
        {metrics}
      </Box>
    )
  }).catch(($, e, next) => next(e))
}
