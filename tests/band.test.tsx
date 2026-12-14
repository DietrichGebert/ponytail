import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { ledgerWriterPath } from '../hooks/band/register'
import { navigation } from '../hooks/band/navigation.mjs'
import { boardHtml, costSummary, parseCsv, tasksFrom } from '../hooks/band/board'
import type { Band } from '../hooks/band/types'
import {
  NO_TOKENS,
  addTokens,
  addedLines,
  callsIn,
  defsIn,
  duration,
  elapsed,
  fmtTokens,
  inProject,
  isTestCommand,
  mainModel,
  markdown,
  metricsSvg,
  parseDefs,
  percent,
  resume,
  sessionTitle,
  snapshot,
  testCounts,
  totalTokens,
  csvRow,
  CSV_HEADER,
  DEF_PATHS,
  GREP_DEFS,
  webhookRequest,
} from '../hooks/band/metrics'

test('definition and caller searches skip binary files', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.repo', () => ({ value: { root: '/repo/shop' } }) as never)
  on('session.id', () => ({ value: 's1' }))
  on('session.turns', () => ({ value: 1 }))
  on('session.usage', () => ({ value: { startedAt: 0, cost: { usd: 0 } } }) as never)
  const searches: string[][] = []
  on('process.run', ($, e) => {
    if (e.argv.includes(GREP_DEFS)) {
      expect(e.init?.env?.GIT_LITERAL_PATHSPECS).toBe('0')
      expect(e.init?.env?.GIT_ICASE_PATHSPECS).toBe('0')
    }
    if (e.argv[0] === 'git' && e.argv[1] === 'grep') searches.push(e.argv)
    return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
  })
  on('fs.read', () => ({ deny: 'missing' }) as never)
  on('fs.list', () => ({ value: [] }))
  on('fs.write', () => ({ value: undefined }))
  on('tool.call', { tool: 'Edit' }, () => ({ result: {}, text: 'ok' }) as never)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  await $.session.start({ cwd: '/repo/shop', surface: null } as never)
  await $.tool.call({ tool: 'Edit', file_path: '/repo/shop/cart.py', old_string: 'def total(items):\n    return sum(items)\n', new_string: '', replace_all: false } as never)
  await $.turn.complete({ answer: '', durationMs: 1000 } as never)
  expect(searches.map(argv => argv.includes('-I'))).toEqual([true, true])
  expect(searches[0]).toEqual(['git', 'grep', '-I', '--untracked', '-nE', GREP_DEFS, '--', ...DEF_PATHS])
})

describe('board', () => {
  const CSV = 'key,started,project,name,cost_usd,turns,agent_minutes,tokens_total,tokens_output,reuse_pct,reused,new,callers_open,tests,level\n' +
    'a-1,2026-10-15 12:00,shop,"Fix ""cart"", totals\nand tax",3.10,6,26.0,1200000,85000,83,5,1,0,14 passed,full\n' +
    'b-2,2026-10-14 09:30,shop,<script>alert(1)</script>,0.50,2,1.5,40000,900,,0,0,0,not run,lite\n'

  test('reads quoted CSV fields with commas, quotes and line breaks', () => {
    const rows = parseCsv(CSV)
    expect(rows.length).toBe(3)
    expect(rows[1]?.[3]).toBe('Fix "cart", totals\nand tax')
    const tasks = tasksFrom(CSV)
    expect(tasks[0]).toEqual({ key: 'a-1', started: '2026-10-15 12:00', project: 'shop', name: 'Fix "cart", totals\nand tax', cost: 3.1, turns: 6, agentMinutes: 26, tokens: 1_200_000, reuse: 83, tests: '14 passed', level: 'full', model: '' })
    expect(tasks[1]?.reuse).toBeNull()
    expect(tasksFrom('not,a,ledger\n1,2,3')).toEqual([])
  })

  test('skips damaged rows between valid sessions and preserves zero and unknown costs', () => {
    const csv = [
      CSV_HEADER,
      'a,2026-10-19 10:00,shop,Free,0,0,0,0,0,,0,0,0,not run,full',
      '\0',
      'b,2026-10-20 10:00,shop,Bad cost,oops,2,1,500',
      'c,2026-10-21 10:00,shop,Truncated',
      'd,2026-10-22 10:00,shop,Missing turns,0, ,1,500',
      'negative,2026-10-23 10:00,shop,Negative tokens,0,2,1,-500',
      'fraction,2026-10-23 10:00,shop,Fractional turns,0,1.5,1,500',
      'percent,2026-10-23 10:00,shop,Invalid percentage,0,1,1,500,50,101',
      'e,,shop,Missing start,0,1,1,500',
      'bad-day,!,shop,Invalid start,0,1,1,500',
      'bad-date,2026-02-30 10:00,shop,Invalid day,0,1,1,500',
      'f,2026-10-24 10:00,shop,Unknown price,,2,1,500,50,,,,,,import,unpriced-model',
    ].join('\n')
    const tasks = tasksFrom(csv)
    expect(tasks.map(t => [t.name, t.cost, t.tokens])).toEqual([['Free', 0, 0], ['Unknown price', null, 500]])
    expect(dataOf(boardHtml(tasks, Date.UTC(2026, 9, 25))).tasks).toEqual(tasks)
  })

  test('cost totals and averages use only sessions with a known price', () => {
    const unknown = { cost: null }
    expect(costSummary([{ cost: 4 }, unknown, { cost: 0 }])).toEqual({ total: 4, average: 2 })
    expect(costSummary([unknown])).toEqual({ total: null, average: null })
    expect(costSummary([{ cost: 0 }])).toEqual({ total: 0, average: 0 })
  })

  const dataOf = (html: string) => JSON.parse(/<script type="application\/json" id="board-data">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? 'null')

  test('only verified aliases collapse into a thread and nested usage is never added twice', () => {
    const chat = '12345678-1000-4000-8000-000000000001', run = 'aaaaaaaa-2000-4000-8000-000000000002'
    const worker = { id: 'child', parentAgentId: 'root', description: '</script><script>bad()</script>' }
    const index = {
      [chat]: { kind: 'chat', savedKey: chat + '-1', savedTotals: '6/44/26', agents: [{ id: 'root', started: '2026-10-15 12:00', turns: 1, tokens: 11, agentMinutes: 2 }, worker] },
      [run]: { batch: '20261212-130000', parent: chat },
    }
    const [row] = tasksFrom(CSV)
    const tasks = [
      { ...row, key: '12345678-1', turns: 2, tokens: 11 },
      { ...row, key: chat + '-1', turns: 6, tokens: 44 },
      { ...row, key: 'aaaaaaaa-2', project: 'case__arm__opus__0', cost: null },
      { ...row, key: 'unrelated-3', project: 'case__arm__opus__0' },
    ]
    const html = boardHtml(tasks, 0, JSON.stringify(index))
    expect(html).not.toContain('<script>bad()')
    const rows = dataOf(html).tasks
    expect(rows.length).toBe(3)
    const main = rows.find((t: { id: string }) => t.id === chat)
    expect([main.turns, main.tokens, main.snapshots[0].tokens]).toEqual([6, 44, 11])
    expect(main.agents).toEqual(index[chat].agents)
    for (const change of [{ key: chat + '-2' }, { tokens: 10 }]) {
      const [updated] = dataOf(boardHtml([{ ...tasks[1], ...change }], 0, JSON.stringify(index))).tasks
      expect(updated.agents).toEqual([{ id: 'root' }, worker])
    }
    const tree = navigation(rows)
    const earlier = navigation([{ ...main, agents: [{ ...main.agents[0], started: '2026-09-01 12:00' }] }])
    expect(earlier.earliest).toBe('2026-09-01 12:00')
    const tokens = (n: { rows: { tokens: number }[] }) => n.rows.reduce((sum, t) => sum + t.tokens, 0)
    const root = tree.projects[0].children[0]
    expect([tokens(tree.home), tokens(root), tokens(root.children[0])]).toEqual([44, 44, 11])
    const differentStart = [{ ...tasks[0], key: '12345678-999' }, ...tasks.slice(1)]
    expect(dataOf(boardHtml(differentStart, 0, JSON.stringify(index))).tasks.length).toBe(4)
    const old = [tasks[0], { ...tasks[0], cost: 5, turns: 3 }, { ...differentStart[0], cost: 2 }]
    const unassigned = dataOf(boardHtml(old, 0, JSON.stringify(index))).tasks
    expect(costSummary(unassigned).total).toBe(7)
    expect(costSummary(dataOf(boardHtml(old, 0)).tasks).total).toBe(7)
    expect(navigation(unassigned).more[3].rows.map((t: { project: string }) => t.project)).toEqual(['shop', 'shop'])
    const benchmark = rows.find((t: { id: string }) => t.id === run)
    expect([benchmark.batch, benchmark.parent, benchmark.cost]).toEqual(['20261212-130000', chat, null])
    const collision = { ...index, [chat.slice(0, -1) + '2']: {} }
    for (const metadata of [JSON.stringify(collision), '{']) {
      expect(dataOf(boardHtml(tasks, 0, metadata)).tasks.length).toBe(4)
    }
  })

  test('keeps chat identity separate from titles and puts the large chart above the activity list', () => {
    const rows = tasksFrom(CSV)
    const page = boardHtml(rows, 0, JSON.stringify({
      a: { kind: 'chat', title: 'Same title', project: 'shop' },
      b: { kind: 'child', title: 'Same title', parent: 'a' },
    }))
    expect(dataOf(page).tasks.map((t: { id: string, name: string, kind: string, parent?: string }) =>
      [t.id, t.name, t.kind, t.parent])).toEqual([['a', 'Same title', 'chat', undefined], ['b', 'Same title', 'child', 'a']])
    expect(page.indexOf('id="kpis"') < page.indexOf('id="stream"')).toBe(true)
    expect(page.indexOf('id="stream"') < page.indexOf('class="grid2"')).toBe(true)
  })

  test('the board carries every task as data no name can break out of', () => {
    const html = boardHtml(tasksFrom(CSV), Date.UTC(2026, 9, 15, 12, 0))
    const data = dataOf(html)
    expect(data.tasks.length).toBe(2)
    expect(data.tasks[1].name).toBe('<script>alert(1)</script>')
    expect(html).not.toContain('<script>alert(1)')
    expect(html).toContain('\\u003cscript>alert(1)\\u003c/script>')
    expect(html).toContain('not a bill')
    expect(html).toContain('id="card"')
    expect(html.split('id="pt-logo"').length).toBe(2)
    expect(html).toContain('href="#pt-logo"')
    expect(html).toContain('<link rel="icon" href="data:image/svg+xml,')
    expect(html).toContain('id="c-time"')
    expect(html).not.toContain('innerHTML')
    expect(html).toContain('id="theme"')
    expect(html).toContain('<html lang="en" data-theme="dark">')
    expect(html).toContain(':root[data-theme=light]{')
    expect(html).toContain(':root[data-theme=system]{')
  })

  test('an empty board still loads and says there are no sessions yet', () => {
    const html = boardHtml([], Date.UTC(2026, 9, 15, 12, 0))
    expect(dataOf(html).tasks).toEqual([])
    expect(html).toContain('No sessions yet')
  })
})

describe('metrics', () => {
  test('adds up tokens and prints them short', () => {
    const t = addTokens(addTokens(NO_TOKENS, { input_tokens: 10, output_tokens: 90, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 }), { input_tokens: 0, output_tokens: 10, cache_read_input_tokens: 140, cache_creation_input_tokens: 0 })
    expect(totalTokens(t)).toBe(1250)
    expect(t.output).toBe(100)
    expect([fmtTokens(950), fmtTokens(1234), fmtTokens(1_240_000), fmtTokens(2000)]).toEqual(['950', '1.2k', '1.2M', '2k'])
  })

  const BASE: Band = {
    level: 'full', model: 'claude-opus-5-5', cost: 31.9, spent: 3.1, turns: 6, turnCosts: [0.42], tokens: { input: 5000, output: 85_000, cacheRead: 1_100_000, cacheWrite: 10_000 },
    busyMs: 1_560_000, name: 'Fix the cart | totals, again', project: 'shop', session: '4c69e3db-57a0', transcript: '', reused: ['to_cents'], created: [],
    removed: [], openCallers: [], tests: { state: 'pass', passed: 14 }, details: false,
  }

  test('a band that starts again mid-session goes on from its row instead of from zero', () => {
    const csv = `${CSV_HEADER}\nother-1,2026-10-14 09:00,shop,Other,1.00,2,3.0,500,50,,0,0,0,not run,full\n4c69e3db-7,2026-10-15 01:10,shop,"Fix the cart, again",46.09,32,55.5,107900000,250000,,0,0,0,stale,full\n`
    const fresh: Band = { ...BASE, name: '', busyMs: 0, tokens: NO_TOKENS }
    const b = resume(fresh, csv, '4c69e3db-7')
    expect(b.name).toBe('Fix the cart, again')
    expect(b.busyMs).toBe(55.5 * 60000)
    expect(totalTokens(b.tokens)).toBe(107_900_000)
    expect(b.tokens.output).toBe(250_000)
    const workers = [{ id: 'a', started: '2026-10-15 01:10', turns: 1, tokens: 10, agentMinutes: 1.03 }]
    expect(resume({ ...fresh, workers }, csv.replace('55.5', '1.0'), '4c69e3db-7').busyMs).toBe(61800)
    const late = [{ ...workers[0], agentMinutes: 1.05 }]
    expect(resume({ ...fresh, workers: late }, csv.replace('55.5', '1.0'), '4c69e3db-7').busyMs).toBe(60000)
    const short = [948, 8052].map((ms, i) => ({ ...workers[0], id: String(i), agentMinutes: ms / 60000 }))
    const restored = resume({ ...fresh, workers: short }, csv.replace('55.5', '0.1'), '4c69e3db-7')
    expect(restored.busyMs).toBe(9000)
    expect(tasksFrom(CSV_HEADER + '\n' + csvRow(snapshot({ ...restored, busyMs: restored.busyMs + 1000 }, 7)))[0].agentMinutes).toBe(0.2)
    // A band that already counted more keeps its own numbers and name.
    const ahead: Band = { ...BASE, spent: 50, turns: 35, busyMs: 4_000_000, tokens: { input: 0, output: 1, cacheRead: 200_000_000, cacheWrite: 0 } }
    expect(resume(ahead, csv, '4c69e3db-7')).toEqual({ ...ahead, ledgerKey: '4c69e3db-7' })
    expect(resume(fresh, csv, 'missing-1')).toEqual(fresh)
    expect(resume(fresh, '', '4c69e3db-7')).toEqual(fresh)
  })

  test('the row names the model that wrote most replies', () => {
    expect(mainModel('"model":"claude-opus-5-5"\n"model":"claude-haiku-5-5"\n"model":"claude-opus-5-5"\n')).toBe('claude-opus-5-5')
    expect(mainModel('')).toBe('')
    const csv = CSV_HEADER + '\n' + csvRow(snapshot(BASE, Date.UTC(2026, 9, 15, 12, 0)))
    expect(tasksFrom(csv).map(t => t.model)).toEqual(['claude-opus-5-5'])
    expect(markdown(snapshot(BASE, Date.UTC(2026, 9, 15, 12, 0)))).toContain('| Model | claude-opus-5-5 |')
  })

  test('the webhook sends the token only over https, or to this machine', () => {
    const row = snapshot(BASE, Date.UTC(2026, 9, 15, 12, 0))
    const sent = webhookRequest('https://board.example.com/tasks', 'ptb_x', true, row)
    expect('refused' in sent).toBe(false)
    if (!('refused' in sent)) {
      expect(sent.init.headers.authorization).toBe('Bearer ptb_x')
      expect(JSON.parse(sent.init.body).key).toBe('4c69e3db-' + Date.UTC(2026, 9, 15, 12, 0))
      expect(JSON.parse(sent.init.body).name).toBe('Fix the cart | totals, again')
    }
    expect(webhookRequest('http://board.example.com/tasks', 'ptb_x', true, row)).toEqual({ refused: 'webhook needs https' })
    expect(webhookRequest('not a url', 'ptb_x', true, row)).toEqual({ refused: 'webhook URL is not a URL' })
    expect('refused' in webhookRequest('http://127.0.0.1:4711/tasks', 'ptb_x', true, row)).toBe(false)
    const quiet = webhookRequest('https://board.example.com/tasks', '', false, row)
    if (!('refused' in quiet)) {
      expect(quiet.init.headers.authorization).toBeUndefined()
      expect(JSON.parse(quiet.init.body).name).toBe('')
    }
  })

  test('agent time reads in seconds, minutes, hours', () => {
    expect([elapsed(45_000), elapsed(130_000), elapsed(4_320_000)]).toEqual(['45s', '2m 10s', '1h 12m'])
  })

  test('the sidebar name is the last custom-title record of the transcript', () => {
    const lines = [
      JSON.stringify({ type: 'custom-title', customTitle: 'First name', sessionId: 's' }),
      JSON.stringify({ type: 'assistant', meta: { type: 'custom-title', customTitle: 'not a record' } }),
      JSON.stringify({ type: 'custom-title', customTitle: '  GitHub issues triage  ' }),
      '{"type":"custom-title", broken',
    ]
    expect(sessionTitle(lines.join('\n'))).toBe('GitHub issues triage')
    expect(sessionTitle(lines.slice(0, 2).join('\n'))).toBe('First name')
    expect(sessionTitle(JSON.stringify({ type: 'custom-title', customTitle: ' ' }))).toBeUndefined()
    expect(sessionTitle(JSON.stringify({ type: 'user', message: { content: 'no title yet' } }))).toBeUndefined()
    expect(sessionTitle(JSON.stringify({ type: 'custom-title', customTitle: 'x'.repeat(80) }))?.length).toBe(60)
  })

  test('the Markdown export holds every value and the task name', () => {
    const md = markdown(snapshot(BASE, Date.UTC(2026, 9, 15, 12, 0)))
    expect(md.split('\n')[0]).toBe('## Fix the cart \\| totals, again')
    expect(md).toContain('| Cost | $3.10 · last turn $0.42 · ⌀ $0.52 / turn |')
    expect(md).toContain('| Agent time | 26m 0s · ⌀ 4m 20s / turn |')
    expect(md).toContain('| Tokens | 1.2M (input 5k, output 85k, cache read 1.1M, cache write 10k) |')
    expect(md).toContain('| Tests | 14 passed |')
  })

  test('the CSV quotes a task name containing punctuation', () => {
    expect(csvRow(snapshot(BASE, Date.UTC(2026, 9, 15, 12, 0)))).toContain('"Fix the cart | totals, again"')
  })

  test('the desktop row is one SVG with real dividers, escaped and cut to fit', () => {
    const svg = metricsSvg(
      [
        { key: 'cost', label: 'cost', value: '$1.20', sub: '' },
        { key: 'callers', label: 'callers', value: '2 open', sub: 'a&b.py:1, a very long path/that/does/not/fit.py:9', tone: 'warning' },
      ],
      [0.1, 0.4],
      300,
    )
    expect(svg.startsWith('<svg')).toBe(true)
    expect(svg.match(/<line /g)?.length).toBe(2)
    expect(svg).toContain('a&amp;b.py')
    expect(svg).toContain('…')
    expect(svg).toContain('class="v warning"')
    expect(svg.match(/<rect /g)?.length).toBe(2)
  })

  test('finds top-level definitions per language', () => {
    expect(defsIn('a.py', 'def to_cents(x):\n    pass\nclass Cart:\n    def total(self): pass')).toEqual(['to_cents', 'Cart'])
    expect(defsIn('a.ts', 'export function formatMoney() {}\nfunction local() {}\nconst x = 1')).toEqual(['formatMoney', 'local'])
    expect(defsIn('README.md', 'def nope():')).toEqual([])
  })

  test('counts calls of existing helpers, never new ones, test files or generic names', () => {
    const known = parseDefs('utils/money.py:4:def to_cents(v):\nutils/io.py:1:def load(p):\ntests/test_x.py:1:def helper():')
    expect([...known.keys()]).toEqual(['to_cents', 'load'])
    const added = addedLines('x = 1', 'x = 1\ny = to_cents(p)\nz = load(f)\nw = parse_price(s)')
    expect(added).not.toContain('x = 1')
    expect(callsIn(added, known, ['parse_price'])).toEqual(['to_cents'])
  })

  test('only files under the project root count, with either slash', () => {
    expect(inProject('/repo/shop/cart.py', '/repo/shop')).toBe(true)
    expect(inProject('/repo/shop/cart.py', '/repo/shop/')).toBe(true)
    expect(inProject('/tmp/scratch/drive.py', '/repo/shop')).toBe(false)
    expect(inProject('/repo/shop-old/cart.py', '/repo/shop')).toBe(false)
    expect(inProject('C:\\Users\\a\\shop\\cart.py', 'C:/Users/a/shop')).toBe(true)
  })

  test('recognises test runs and their counts', () => {
    expect(isTestCommand('npm test')).toBe(true)
    expect(isTestCommand('cd api && python -m pytest -q')).toBe(true)
    expect(isTestCommand('npm install')).toBe(false)
    expect(testCounts('===== 14 passed, 1 failed in 0.31s =====')).toEqual({ passed: 14, failed: 1 })
    expect(testCounts('ℹ pass 141\nℹ fail 1')).toEqual({ passed: 141, failed: 1 })
    expect(testCounts('ok')).toEqual({ passed: undefined, failed: undefined })
  })

  test('shows the reuse share only once there is something to share, and a readable time', () => {
    expect(percent(5, 1)).toBe(83)
    expect(percent(0, 1)).toBeUndefined()
    expect(percent(0, 0)).toBeUndefined()
    expect(duration(45)).toBe('45m')
    expect(duration(210)).toBe('3h 30m')
  })
})

const BAND = {
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 12, bodyColumns: 100, scroll: { offset: 0, bodyRows: 12 }, view: {} },
} as const

test('the band switches between compact and details on terminal and desktop', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'ponytail', surface, ...BAND })
    expect(await ui.find({ key: 'level' })).toBeDefined()
    expect(await ui.find({ key: 'board' })).toBeDefined()
    expect(await ui.find({ key: 'level-ultra' })).toBeUndefined()

    await ui.press({ key: 'details' })
    expect(await ui.find({ key: 'level-ultra' })).toBeDefined()
    expect(await ui.find({ key: 'board' })).toBeDefined()
    if (surface === 'desktop') expect(await ui.find({ type: 'Svg' })).toBeDefined()
    else expect(await ui.find({ type: 'Text', text: /cost/ })).toBeDefined()

    await ui.press({ key: 'details' })
    expect(await ui.find({ key: 'level' })).toBeDefined()
    await ui.unmount()
  }
})

test('the row takes bodyColumns only in the terminal, where a Button is as wide as its cells', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  for (const [surface, width] of [['terminal', 100], ['vscode', undefined]] as const) {
    const ui = await $.ui.mount({ plugin: 'ponytail', surface, ...BAND })
    expect((await ui.find({ type: 'Box' }))?.props.width).toBe(width)
    await ui.press({ key: 'details' })
    expect((await ui.find({ type: 'Box' }))?.props.width).toBe(width)
    await ui.unmount()
  }
})

test('the details view has its line without empty rows, and off the terminal its columns share the row', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  for (const surface of ['terminal', 'vscode'] as const) {
    const ui = await $.ui.mount({ plugin: 'ponytail', surface, ...BAND })
    await ui.press({ key: 'details' })
    expect(await ui.find({ type: 'Text', text: /─/ })).toBeDefined()
    expect((await ui.find({ type: 'Box' }))?.props.gap).toBe(0)
    const cost = (await ui.find({ key: 'cost' }))?.props
    expect(surface === 'terminal' ? cost?.width : cost?.flexGrow).toBe(surface === 'terminal' ? 31 : 1)
    // The view is stored, so the next surface would start in details: switch back.
    await ui.press({ key: 'details' })
    await ui.unmount()
  }
  // The desktop keeps a gap above its SVG, whose top line would otherwise touch the buttons.
  const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'desktop', ...BAND })
  await ui.press({ key: 'details' })
  expect((await ui.find({ type: 'Box' }))?.props.gap).toBe(1)
  await ui.unmount()
})

test('after /ponytail band the band draws nothing', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('fs.read', ($, e, next) => (e.path === '/home/u/.claude/.ponytail-band' ? { value: 'off' } : next(e)))
  // What Claude Code draws without the band.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>prompt only</Text>
  })
  const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
  expect(await ui.find({ type: 'Text', text: /prompt only/ })).toBeDefined()
  expect(await ui.find({ key: 'level' })).toBeUndefined()
  expect(await ui.find({ key: 'board' })).toBeUndefined()
  await ui.unmount()
})

test('a hidden band skips scans and records, then starts when shown', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let hidden = true
  let scans = 0
  let ledgerWrites = 0
  let boardWrites = 0
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('fs.read', ($, e, next) => {
    if (e.path.endsWith('.ponytail-band')) return hidden ? { value: 'off' } : next(e)
    if (e.path.endsWith('.csv')) return { deny: 'cannot read' } as never
    return next(e)
  })
  on('fs.exists', () => ({ value: false }))
  on('session.repo', () => ({ value: { root: '/repo/shop' } }) as never)
  on('session.id', () => ({ value: 's1' }))
  on('session.turns', () => ({ value: 1 }))
  on('session.usage', () => ({ value: { startedAt: 0, cost: { usd: 0.5 } } }) as never)
  on('process.run', ($, e) => {
    // The ledger row is written by its own process; the definition scan is the git grep.
    if (e.argv[0] === 'node') {
      ledgerWrites++
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    }
    scans++
    return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
  })
  on('fs.list', () => ({ value: [] }))
  on('fs.write', () => { boardWrites++; return { value: undefined } })
  on('ui.status', () => ({ value: undefined }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('command.run', () => ({ text: '' }))
  on('tool.call', { tool: 'Bash' }, () => ({ result: {}, text: '' }) as never)
  on('turn.complete', () => ({ text: '' }))
  await $.session.start({ cwd: '/repo/shop', surface: null } as never)
  await $.command.run({ command: 'clear', args: '' })
  await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  await $.turn.complete({ answer: '', durationMs: 1000 } as never)
  expect(scans).toBe(0)
  expect(ledgerWrites).toBe(0)
  expect(boardWrites).toBe(0)
  hidden = false
  await $.turn.complete({ answer: '', durationMs: 1000 } as never)
  expect(scans).toBe(1)
  expect(ledgerWrites).toBe(1)
  expect(boardWrites).toBe(1)
  const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
  expect(await ui.find({ type: 'Text', text: /last \$0\.00/ })).toBeUndefined()
  await ui.unmount()
})

test('a hidden render invalidates an in-flight scan before it can initialize', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let hidden = false
  let session = 's1'
  let scans = 0
  let release: (() => void) | undefined
  let began: (() => void) | undefined
  const entered = new Promise<void>(resolve => { began = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('fs.read', ($, e, next) => e.path.endsWith('.ponytail-band') && hidden ? { value: 'off' } : next(e))
  on('session.id', () => ({ value: session }))
  on('session.repo', () => ({ value: { root: '/repo/shop' } }) as never)
  on('session.usage', () => ({ value: { startedAt: 0, cost: { usd: 1 } } }) as never)
  on('process.run', async () => {
    scans++
    if (scans === 1) { began?.(); await gate }
    return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('tool.call', { tool: 'Bash' }, () => ({ result: {}, text: '' }) as never)
  on('ui.render', ($, e) => { const { Text } = $.ui.resolve(e); return <Text>prompt only</Text> })
  const first = $.session.start({ cwd: '/repo/shop', surface: null } as never)
  await entered
  hidden = true
  const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
  await ui.unmount()
  session = 's2'
  hidden = false
  release?.()
  await first
  await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  expect(scans).toBe(2)
})

test('a session change during initialization does not record the old turn', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let session = 's1'
  let release: (() => void) | undefined
  let began: (() => void) | undefined
  const entered = new Promise<void>(resolve => { began = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let writes = 0
  on('session.id', () => ({ value: session }))
  on('session.repo', () => ({ value: { root: '/repo/shop' } }) as never)
  on('session.usage', () => ({ value: { startedAt: 0, cost: { usd: 1 } } }) as never)
  on('process.run', async () => { began?.(); await gate; return { value: { exitCode: 1, stdout: '', stderr: '' } } as never })
  on('fs.write', () => { writes++; return { value: undefined } })
  on('turn.complete', () => ({ text: '' }))
  const turn = $.turn.complete({ answer: '', durationMs: 1000 } as never)
  await entered
  session = 's2'
  release?.()
  await turn
  expect(writes).toBe(0)
})

for (const command of ['clear', 'resume', 'branch']) {
  test(`after /${command} the band shows the level again, with no session.start`, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    let session = 's1'
    on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('fs.read', ($, e, next) => (e.path === '/home/u/.claude/.ponytail-active' ? { value: 'full' } : next(e)))
    on('session.repo', () => ({ value: { root: '/repo/shop' } }) as never)
    on('session.id', () => ({ value: session }))
    // /clear, /resume and /branch go on under another session id; /help stays in this one.
    on('command.run', ($, e) => {
      if (e.command !== 'help') session = 's2'
      return { text: '' }
    })
    const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
    await $.command.run({ command: 'help', args: '' })
    expect(await ui.find({ key: 'level', text: /full/ })).toBeUndefined()
    await $.command.run({ command, args: '' })
    expect(await ui.find({ key: 'level', text: /full/ })).toBeDefined()
    await ui.unmount()
  })
}

test("another plugin's command runs without the band's hook, so its output is not labelled ponytail", async ($, on) => {
  let reads = 0
  on('session.id', () => (reads++, { value: 's1' }))
  on('command.run', () => ({ text: '' }))
  await $.command.run({ command: 'anymodel', args: '' })
  expect(reads).toBe(0)
})

test('the Node helper path keeps the Windows drive or network share', () => {
  expect(ledgerWriterPath('file:///C:/My%20Plugins/band/register.tsx')).toBe('C:/My Plugins/band/ledger.js')
  expect(ledgerWriterPath('file://server/share/My%20Plugins/band/register.tsx')).toBe('//server/share/My Plugins/band/ledger.js')
})

test('a resumed Windows session sends its old totals and both keys to the locked writer', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const env: Record<string, string> = { OS: 'Windows_NT', XDG_CONFIG_HOME: 'C:/Users/u/.config' }
  on('env.get', ($, e) => ({ value: env[e.name] }))
  on('session.repo', () => ({ value: { root: 'C:/repo/shop' } }) as never)
  const session = 'abcd1234-1111-4111-8111-111111111111'
  on('session.id', () => ({ value: session }))
  on('session.turns', () => ({ value: 2 }))
  on('session.usage', () => ({ value: { startedAt: 0, cost: { usd: 0.5 } } }) as never)
  let ledger: { file: string; key: string; legacyKey: string; restoredKey: string; row: string; transcript: string; workers: Band['workers'] } | undefined
  const old = CSV_HEADER + '\nabcd1234-0,1970-01-01 00:00,shop,Previous\rtask,0.40,1,1.5,120,20,50,2,2,1,7 passed,full,model\n'
  on('process.run', ($, e) => {
    if (e.argv[0] === 'mkdir') return { deny: 'mkdir: not found' }
    if (e.argv[0] === 'node') {
      expect(e.argv).toEqual(['node', ledgerWriterPath(new URL('../hooks/band/register.tsx', import.meta.url).href)])
      const input = JSON.parse(e.init!.stdin!)
      if (input.read) {
        expect(input.key).toBe(session + '-0')
        expect(input.claimLegacy).toBe(true)
        return { value: { exitCode: 0, stdout: JSON.stringify({ csv: old.replace(input.legacyKey, input.key), changed: false, workers: [saved] }), stderr: '' } } as never
      }
      ledger = input
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    }
    return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
  })
  on('fs.exists', ($, e) => ({ value: e.path.replace(/\\/g, '/').endsWith('/shop.csv') || e.path.endsWith(session + '.jsonl') }))
  on('session.root', () => ({ value: 'C:/repo/shop' }))
  const saved = { id: 'worker-a', started: '1970-01-01 00:00', completed: true, tokens: 31, turns: 1, agentMinutes: 0.5 }
  on('fs.read', () => ({ deny: 'file too large' }) as never)
  on('fs.list', () => ({ value: [] }))
  const written: string[] = []
  on('fs.write', ($, e) => {
    // The engine writes the path with this OS's separator.
    written.push(e.path.replace(/\\/g, '/'))
    return { value: undefined }
  })
  const status: unknown[] = []
  on('ui.status', ($, e) => {
    status.push(e)
    return { value: undefined }
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '1 failed', stderr: '', interrupted: false }, text: '1 failed', isError: true }) as never)
  let copied = ''
  on('ui.copy', ($, e) => { copied = e.text; return { value: { isCopied: true as const } } })
  on('ui.toast', () => ({ value: undefined }))
  await $.session.start({ cwd: 'C:/repo/shop', surface: null } as never)
  const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
  await ui.press({ key: 'details' })
  expect(await ui.find({ type: 'Text', text: /^7 passed$/ })).toBeDefined()
  await ui.press({ key: 'copy' })
  expect(copied).toContain('| Tests | 7 passed |')
  await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  expect(await ui.find({ type: 'Text', text: /^1 failed$/ })).toBeDefined()
  await ui.press({ key: 'copy' })
  expect(copied).toContain('| Tests | 1 failed |')
  await ui.unmount()
  await $.turn.complete({ answer: '', agentId: 'worker-a', durationMs: 60000,
    usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as never)
  expect(ledger?.transcript.endsWith(session + '.jsonl')).toBe(true)
  expect(ledger?.workers).toEqual([{ id: saved.id, started: saved.started, turns: 2, tokens: 43, agentMinutes: 1.5 }])
  expect(parseCsv(ledger!.row)[0].slice(4, 16)).toEqual(['0.40', '1', '2.5', '132', '22', '50', '2', '2', '1', '1 failed', 'full', 'model'])
  await $.turn.complete({ answer: '', durationMs: 6000, usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as never)
  expect(JSON.stringify(status)).not.toContain('could not write the task ledger')
  // Off Windows a C: path is relative, so the working dir comes in front of it: compare the end.
  expect(ledger?.file.endsWith('C:/Users/u/.config/ponytail/band/shop.csv')).toBe(true)
  expect(ledger?.key).toBe(session + '-0')
  expect(ledger?.legacyKey).toBe('abcd1234-0')
  expect(ledger?.restoredKey).toBe(session + '-0')
  const [values] = parseCsv(ledger!.row)
  expect(values[0]).toBe(session + '-0')
  expect(values[3]).toBe('Previous\rtask')
  expect(values.slice(6, 9)).toEqual(['2.6', '144', '24'])
  expect(written.length).toBe(2)
  expect(written[0]?.endsWith('C:/Users/u/.config/ponytail/band/board.html')).toBe(true)
})

async function ledgerTurn(engine: Engine, on: On, opts: { usd: number; tokens?: number; durationMs?: number; prompt?: string; fail?: 'ledger' | 'list' | 'read' | 'board' | 'startup' | 'restore' }) {
  mock.clock(on)
  mock.store(on)
  const basename = (file: string) => file.split(/[\\/]/).pop() ?? ''
  const written: string[] = []
  const snapshots: { row: string; agentId?: string; workers?: Band['workers'] }[] = []
  on('env.get', ($, e) => ({ value: e.name === 'XDG_CONFIG_HOME' ? '/cfg' : undefined }))
  on('session.repo', () => ({ value: { root: '/repo/shop' } }) as never)
  on('session.id', () => ({ value: 's1' }))
  on('session.turns', () => ({ value: 1 }))
  let lookups = 0
  on('session.usage', () => opts.fail === 'startup' && lookups++ === 0 ? { deny: 'temporarily unavailable' } as never
    : { value: { startedAt: 0, cost: { usd: opts.usd } } } as never)
  on('process.run', ($, e) => {
    if (e.argv[0] === 'node' && opts.fail !== 'ledger') {
      const ledger = JSON.parse(e.init!.stdin!)
      if (ledger.read) return { value: { exitCode: opts.fail === 'restore' ? 1 : 0, stdout: JSON.stringify({ csv: '', changed: false }), stderr: '' } } as never
      snapshots.push(ledger)
      written.push(basename(ledger.file))
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    }
    return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
  })
  on('fs.exists', ($, e) => ({ value: basename(e.path) === 'band' || (opts.fail === 'restore' && basename(e.path) === 'shop.csv') }))
  on('fs.list', ($, e) => {
    if (basename(e.path) !== 'band') return { value: [] }
    if (opts.fail === 'list') return { deny: 'cannot list ledger directory' } as never
    return { value: [{ kind: 'file', name: 'shop.csv' }] } as never
  })
  on('fs.read', ($, e) => basename(e.path) === 'shop.csv' && opts.fail !== 'read' && opts.fail !== 'restore'
    ? { value: CSV_HEADER }
    : { deny: 'cannot read' } as never)
  on('fs.write', ($, e) => {
    if (opts.fail === 'board') return { deny: 'over 4 MiB' } as never
    written.push(basename(e.path))
    return { value: undefined }
  })
  const status: (string | undefined)[] = []
  on('ui.status', ($, e) => {
    status.push(e.text)
    return { value: undefined }
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  await engine.session.start({ cwd: '/repo/shop', surface: null } as never)
  if (opts.prompt) await engine.prompt.submit({ text: opts.prompt, wait: false, origin: { kind: 'composer' } })
  await engine.turn.complete({ answer: '', durationMs: opts.durationMs ?? 1000, usage: opts.tokens === undefined ? undefined : {
    input_tokens: opts.tokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
  } } as never)
  return { written, status, snapshots, get localRow() { return snapshots.at(-1)?.row ?? '' } }
}

for (const enabled of [true, false]) {
  const options = { ledger: enabled, webhookUrl: 'https://board.example.test/tasks' }
  test(`the live band shows 310 seconds, 44 tokens and one main turn (ledger: ${enabled})`, { options }, async ($, on) => {
    const sent: { key: string; agentMs: number; turns: number; tokens: Band['tokens'] }[] = []
    on('http.fetch', ($, e) => {
      sent.push(JSON.parse(e.init!.body as string))
      return { value: { ok: true, status: 200, headers: {}, body: '' } } as never
    })
    const ledger = await ledgerTurn($, on, { usd: 0, tokens: 22, durationMs: 10_000 })
    await $.turn.complete({ answer: '', agentId: 'worker', durationMs: 300_000, usage: {
      input_tokens: 20, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
    } } as never)
    expect(sent.map(row => [row.key, row.agentMs, totalTokens(row.tokens), row.turns])).toEqual([
      ['s1-0', 10000, 22, 1], ['s1-0', 310000, 44, 1],
    ])
    if (enabled) {
      const [task] = tasksFrom(CSV_HEADER + '\n' + ledger.localRow)
      expect([task?.agentMinutes, task?.tokens, task?.turns]).toEqual([5.2, 44, 1])
    } else expect(ledger.written).toEqual([])
    const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
    await ui.press({ key: 'details' })
    for (const text of [/^5m 10s$/, /^44$/, /^1 turn$/]) expect(await ui.find({ type: 'Text', text })).toBeDefined()
    await ui.unmount()
  })
}

test('overlapping completions save each worker with its own counters', async ($, on) => {
  const ledger = await ledgerTurn($, on, { usd: 0, tokens: 22, durationMs: 6000 })
  const workers = [{ agentId: 'first', durationMs: 60000, tokens: 11 }, { agentId: 'second', durationMs: 120000, tokens: 22 }]
  await Promise.all(workers.map(({ agentId, durationMs, tokens }) => $.turn.complete({ answer: '', agentId, durationMs,
    usage: { input_tokens: tokens, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  } as never)))
  let tenths = 1, tokens = 22
  expect(ledger.snapshots.length).toBe(3)
  expect(ledger.snapshots[2].workers?.map(w => w.id).sort()).toEqual(['first', 'second'])
  for (const saved of ledger.snapshots.slice(1)) {
    const worker = workers.find(w => w.agentId === saved.agentId)!
    const breakdown = saved.workers?.find(w => w.id === saved.agentId)
    expect([breakdown?.tokens, breakdown?.agentMinutes, breakdown?.turns]).toEqual([worker.tokens, worker.durationMs / 60000, 1])
    tenths += worker.durationMs / 6000
    tokens += worker.tokens
    const [task] = tasksFrom(CSV_HEADER + '\n' + saved.row)
    expect([task?.agentMinutes, task?.tokens, task?.turns]).toEqual([tenths / 10, tokens, 1])
  }
})

test('a slow team board receives the main snapshot before the final subagent totals', {
  options: { webhookUrl: 'https://board.example.test/tasks' },
}, async ($, on) => {
  let release!: () => void, delivered!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  const finished = new Promise<void>(resolve => { delivered = resolve })
  const sent: number[] = [], applied: number[] = []
  on('http.fetch', async ($, e) => {
    const { agentMs } = JSON.parse(e.init!.body as string)
    sent.push(agentMs)
    if (agentMs === 10000) await wait
    applied.push(agentMs)
    if (agentMs === 310000) delivered()
    return { value: { ok: true, status: 200, headers: {}, body: '' } } as never
  })
  const ledger = await ledgerTurn($, on, { usd: 0, tokens: 22, durationMs: 10000 })
  await $.turn.complete({ answer: '', agentId: 'worker', durationMs: 300000 } as never)
  expect(tasksFrom(CSV_HEADER + '\n' + ledger.localRow)[0]?.agentMinutes).toBe(5.2)
  expect(sent).toEqual([10000])
  release()
  await finished
  expect(applied).toEqual([10000, 310000])
})

test('a session that used no tokens and cost nothing writes no ledger row or board', async ($, on) => {
  const { written, status } = await ledgerTurn($, on, { usd: 0 })
  expect(written).toEqual([])
  expect(status).toEqual([])
})

test('a zero-cost session with tokens still updates the ledger and board', async ($, on) => {
  const { written } = await ledgerTurn($, on, { usd: 0, tokens: 1 })
  expect(written).toEqual(['shop.csv', 'board.html'])
})

test('an unavailable start time prevents an unverified local write', async ($, on) => {
  const { written, status } = await ledgerTurn($, on, { usd: 1, tokens: 44, fail: 'startup' })
  expect(written).toEqual([])
  expect(status.join(' ')).toContain('session start time unavailable')
})

test('a webhook-only session reports its turn even if the old ledger cannot be read', {
  options: { ledger: false, webhookUrl: 'https://board.example.test/tasks' },
}, async ($, on) => {
  let tokens = 0
  on('http.fetch', ($, e) => {
    tokens = totalTokens(JSON.parse(e.init!.body as string).tokens)
    return { value: { ok: true, status: 200, headers: {}, body: '' } } as never
  })
  const { written } = await ledgerTurn($, on, { usd: 1, tokens: 44, fail: 'restore' })
  expect(written).toEqual([])
  expect(tokens).toBe(44)
})

test('a failed ledger write reports the ledger error and skips the board', async ($, on) => {
  const { written, status } = await ledgerTurn($, on, { usd: 0.5, fail: 'ledger' })
  expect(written).toEqual([])
  expect(status).toContain('ponytail band: could not write the task ledger. Reopen the session to retry.')
})

for (const fail of ['list', 'read', 'board'] as const) {
  test(`a board failure at ${fail} keeps the row and reports the board error`, async ($, on) => {
    const { written, status } = await ledgerTurn($, on, { usd: 0.5, fail })
    expect(written).toEqual(['shop.csv'])
    expect(status).toContain('ponytail band: could not write the board')
    expect(status).not.toContain('ponytail band: could not write the task ledger. Reopen the session to retry.')
  })
}

for (const [scenario, opts, warning] of [
  ['an empty session', { usd: 0 }, undefined],
  ['a failed board write', { usd: 0.5, fail: 'board' }, 'ponytail band: could not write the board'],
] as const) {
  test(`the webhook receives ${scenario} and keeps its board status`, { options: { webhookUrl: 'https://board.example.test/tasks' } }, async ($, on) => {
    let sent = 0
    on('http.fetch', () => {
      sent++
      return { value: { ok: true, status: 200, headers: {}, body: '' } } as never
    })
    const { status } = await ledgerTurn($, on, opts)
    expect(sent).toBe(1)
    expect(status.at(-1)).toBe(warning)
  })
}

for (const sendNames of [undefined, false, true]) {
  const options = { webhookUrl: 'https://board.example.test/tasks', ...(sendNames === undefined ? {} : { sendNames }) }
  test(`webhook task name with sendNames ${sendNames ?? 'unset'}`, { options }, async ($, on) => {
    on('prompt.submit', ($, e) => ({ text: e.text }))
    const sentNames: string[] = []
    on('http.fetch', ($, e) => {
      sentNames.push(JSON.parse(e.init!.body as string).name)
      return { value: { ok: true, status: 200, headers: {}, body: '' } } as never
    })
    const name = 'Check cart totals'
    const { localRow } = await ledgerTurn($, on, { usd: 0.5, prompt: name + '\nUse the sample order.' })
    expect(tasksFrom(CSV_HEADER + '\n' + localRow).map(task => task.name)).toEqual([name])
    expect(sentNames).toEqual([sendNames ? name : ''])
  })
}

for (const [before, after] of [['old', 'shop'], ['my app', 'my_app'], ['shop', '/']]) {
  test(`a task moving from ${before} to ${after} keeps its counters and project on a worker save`, async ($, on) => {
    mock.clock(on)
    mock.store(on)
    const dir = '/home/u/.config/ponytail/band'
    const file = (name: string) => `${dir}/${name.replace(/[^\w.-]/g, '_')}.csv`
    const row = `s1-0,1970-01-01 00:00,${before},Fix cart,0.50,3,12.0,9000,100,,0,0,0,not run,full`
    const files: Record<string, string> = { [file(before)]: CSV_HEADER + '\n' + row }
    const projects: string[] = []
    let project = before, saved = ''
    const pages: string[] = []
    on('env.get', ($, e) => ({ value: e.name === 'XDG_CONFIG_HOME' ? '/home/u/.config' : undefined }))
    on('session.repo', () => ({ value: { root: project === '/' ? '/' : '/repo/' + project } }) as never)
    on('session.id', () => ({ value: 's1' }))
    on('session.usage', () => ({ value: { startedAt: 0, cost: { usd: 0.5 } } }) as never)
    on('process.run', ($, e) => {
      if (e.argv[0] !== 'node') return { value: { exitCode: 1, stdout: '', stderr: '' } } as never
      const input = JSON.parse(e.init!.stdin!)
      if (input.read) {
        projects.push(input.project)
        const csv = CSV_HEADER + '\n' + row.replace(',' + before + ',', ',' + input.project + ',')
        const changed = input.project !== before
        if (changed) {
          files[file(before)] = CSV_HEADER
          files[file(project)] = csv
        }
        return { value: { exitCode: 0, stdout: JSON.stringify({ csv, changed }), stderr: '' } } as never
      }
      saved = input.row
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    on('fs.exists', ($, e) => ({ value: e.path in files }))
    on('fs.read', ($, e) => (e.path in files ? { value: files[e.path] } : { deny: 'missing' }) as never)
    on('fs.list', ($, e) => ({ value: e.path === dir ? Object.keys(files).map(p => ({ name: p.slice(dir.length + 1), kind: 'file' })) : [] }) as never)
    on('fs.write', ($, e) => {
      if (e.path.endsWith('/board.html')) pages.push(e.text)
      return { value: undefined }
    })
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('turn.complete', () => ({ text: '' }))
    await $.session.start({ cwd: '/repo/' + before, surface: null } as never)
    project = after
    await $.session.start({ cwd: '/repo/' + after, surface: null } as never)
    expect(projects).toEqual([before, after])
    expect(pages.length).toBe(1)
    const data = JSON.parse(/<script type="application\/json" id="board-data">([\s\S]*?)<\/script>/.exec(pages[0])?.[1] ?? 'null')
    expect(data?.tasks.map((t: { project: string }) => t.project)).toEqual([after])
    const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
    await ui.press({ key: 'details' })
    for (const text of [/^12m 0s$/, /^9k$/, /^3 turns$/]) expect(await ui.find({ type: 'Text', text })).toBeDefined()
    await ui.unmount()
    await $.turn.complete({ answer: '', agentId: 'worker', durationMs: 60000,
      usage: { input_tokens: 44, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as never)
    const [task] = tasksFrom(CSV_HEADER + '\n' + saved)
    expect([task?.project, task?.agentMinutes, task?.tokens, task?.turns]).toEqual([after, 13, 9044, 3])
  })
}

test('the transcript is found with no classic hook, in its named folder or any other', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let session = 's1'
  const projects = '/home/u/.claude/projects'
  let titles: Record<string, string> = { [`${projects}/-repo-shop-v2/s1.jsonl`]: 'Cart totals' }
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.repo', () => ({ value: { root: '/repo/shop' } }) as never)
  on('session.root', () => ({ value: '/repo/shop.v2' }))
  on('session.id', () => ({ value: session }))
  on('session.turns', () => ({ value: 1 }))
  on('session.usage', () => ({ value: { startedAt: 0, cost: { usd: 0.5 } } }) as never)
  const listed: string[] = []
  on('fs.list', ($, e) => {
    listed.push(e.path)
    return { value: e.path === projects ? [{ name: '-repo-shop-v2', kind: 'dir' }, { name: 'notes.txt', kind: 'file' }, { name: '-wt', kind: 'dir' }] : [] } as never
  })
  on('fs.exists', ($, e) => ({ value: e.path in titles }))
  const rows: string[] = []
  on('process.run', ($, e) => {
    if (e.argv[0] === 'node') {
      rows.push(JSON.parse(e.init!.stdin!).row)
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    }
    const title = e.argv[0] === 'grep' && e.argv[1] === '-F' ? titles[e.argv.at(-1) ?? ''] : undefined
    return { value: { exitCode: title ? 0 : 1, stdout: title ? `${JSON.stringify({ type: 'custom-title', customTitle: title })}\n` : '', stderr: '' } } as never
  })
  on('fs.read', () => ({ deny: 'missing' }) as never)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  // Only non-classic events fire, as when cc-plugin-sec-default skips every classic.* hook.
  await $.session.start({ cwd: '/repo/shop.v2', surface: null } as never)
  await $.turn.complete({ answer: '', durationMs: 1000 } as never)
  expect(rows.at(-1)).toContain('Cart totals')
  // The folder its rule names held the file, so no folder was listed.
  expect(listed).not.toContain(projects)
  // A worktree moves the file under the same id, and the session is renamed there.
  titles = { [`${projects}/-wt/s1.jsonl`]: 'Cart totals, split' }
  await $.turn.complete({ answer: '', durationMs: 1000 } as never)
  expect(rows.at(-1)).toContain('Cart totals, split')
  // /clear goes on under another id, in a folder the rule does not name (a hashed long name, say).
  session = 's2'
  titles = { ...titles, [`${projects}/-wt/s2.jsonl`]: 'Refunds' }
  await $.turn.complete({ answer: '', durationMs: 1000 } as never)
  expect(rows.at(-1)).toContain('Refunds')
})

test('without HOME (Windows) the band reads its flags under USERPROFILE', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  on('env.get', ($, e) => ({ value: e.name === 'USERPROFILE' ? 'C:\\Users\\u' : undefined }))
  // The engine may hand the path on with either separator, and off Windows a C: path is relative,
  // so the working dir comes in front of it: compare the end.
  const reads: string[] = []
  on('fs.read', ($, e, next) => {
    reads.push(e.path.replaceAll('\\', '/'))
    return reads.at(-1)?.endsWith('C:/Users/u/.claude/.ponytail-band') ? { value: 'off' } : next(e)
  })
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>prompt only</Text>
  })
  const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
  expect(reads.some(path => path.endsWith('C:/Users/u/.claude/.ponytail-band'))).toBe(true)
  expect(await ui.find({ key: 'level' })).toBeUndefined()
  await ui.unmount()
})

test('another mod drawing above the prompt shows below the band, in compact and in details', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  // Another mod in the same slot, beneath ponytail in the chain.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>other band</Text>
  })
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ plugin: 'ponytail', surface, ...BAND })
    expect(await ui.find({ key: 'level' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /other band/ })).toBeDefined()

    await ui.press({ key: 'details' })
    expect(await ui.find({ key: 'level-ultra' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /other band/ })).toBeDefined()
    // back to compact for the next surface
    await ui.press({ key: 'details' })
    await ui.unmount()
  }
})

test('review and audit run the same commands a person types', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const sent: string[] = []
  on('command.run', ($, e) => {
    sent.push(`/${e.command} ${e.args}`.trim())
    return { text: '' }
  })
  const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
  // The level pill opens the four levels instead of switching: no command, no turn.
  await ui.press({ key: 'level' })
  expect(await ui.find({ key: 'level-ultra' })).toBeDefined()
  expect(sent).toEqual([])
  await ui.press({ key: 'level-lite' })
  expect(sent).toEqual(['/ponytail:ponytail lite'])
  sent.length = 0
  await ui.press({ key: 'review' })
  await ui.press({ key: 'audit' })
  expect(sent).toEqual(['/ponytail:ponytail-review', '/ponytail:ponytail-audit'])
  await ui.unmount()
})

test('copy hands the task to the clipboard as Markdown', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  const copied: string[] = []
  on('ui.copy', ($, e) => {
    copied.push(e.text)
    return { value: { isCopied: true as const } }
  })
  on('ui.toast', () => ({ value: undefined }))
  const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })
  await ui.press({ key: 'details' })
  expect(await ui.find({ key: 'task' })).toBeUndefined()
  await ui.press({ key: 'copy' })
  expect(copied.length).toBe(1)
  expect(copied[0]).toContain('## Untitled session')
  expect(copied[0]).toContain('| Turns | 0 |')
  await ui.unmount()
})

test('a test run shows its count, and an edit in the project after it marks the tests stale', async ($, on) => {
  mock.clock(on)
  // The first tool.call now finishes the band's setup (no session.start came before it).
  mock.store(on)
  on('session.id', () => ({ value: 's1' }))
  on('env.get', ($, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
  on('session.usage', () => ({ value: { startedAt: 0, cost: { usd: 0 } } }) as never)
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: '' } }) as never)
  on('session.repo', () => ({ value: { root: '/repo' } }) as never)
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: 'ℹ pass 14', stderr: '', interrupted: false }, text: 'ℹ pass 14' }) as never)
  on('tool.call', { tool: 'Edit' }, () => ({ result: {}, text: 'ok' }) as never)
  const ui = await $.ui.mount({ plugin: 'ponytail', surface: 'terminal', ...BAND })

  await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  expect(await ui.find({ type: 'Text', text: /✓ 14 tests/ })).toBeDefined()

  // A scratch script outside the project changes nothing (#1300).
  await $.tool.call({ tool: 'Edit', file_path: '/tmp/scratch/drive.py', old_string: 'a = 1', new_string: 'def send():\n  pass', replace_all: false } as never)
  expect(await ui.find({ type: 'Text', text: /✓ 14 tests/ })).toBeDefined()

  await $.tool.call({ tool: 'Edit', file_path: '/repo/cart.py', old_string: 'a = 1', new_string: 'a = 2', replace_all: false } as never)
  expect(await ui.find({ type: 'Text', text: /no test since change/ })).toBeDefined()
  await ui.unmount()
})
