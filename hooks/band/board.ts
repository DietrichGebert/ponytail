// The task board: one self-contained HTML page built from the band's CSV ledgers.
// No server and no network: inline CSS, inline SVG and a few lines of script.

import { LOGO_PATHS, LOGO_VIEWBOX } from './logo'

export const duration = (minutes: number) =>
  minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`

// Agent time reads better with seconds while it is short.
export const elapsed = (ms: number) => {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return duration(Math.round(s / 60))
}

export const fmtTokens = (n: number) =>
  n < 1000 ? `${n}` : n < 1e6 ? `${+(n / 1e3).toFixed(1)}k` : `${+(n / 1e6).toFixed(1)}M`

export type Task = {
  key: string
  started: string
  project: string
  name: string
  cost: number | null
  turns: number
  agentMinutes: number
  tokens: number
  reuse: number | null
  tests: string
  level: string
  model: string
}

// RFC 4180 rows: quoted fields may hold commas, doubled quotes and line breaks.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  // Ponytail writes LF or CRLF. Old unquoted titles can contain a lone CR.
  const crOnly = !text.includes('\n')
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"'
        i++
      } else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n' || (c === '\r' && (crOnly || text[i + 1] === '\n'))) {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      if (row.some(f => f !== '')) rows.push(row)
      row = []
      field = ''
    } else field += c
  }
  row.push(field)
  if (row.some(f => f !== '')) rows.push(row)
  return rows
}

export function tasksFrom(text: string): Task[] {
  const [head, ...rows] = parseCsv(text)
  if (!head?.includes('key') || !head.includes('cost_usd')) return []
  const at = (row: string[], col: string) => row[head.indexOf(col)] ?? ''
  const num = (row: string[], col: string) => {
    const value = at(row, col).trim()
    return value ? Number(value) : NaN
  }
  return rows.flatMap(row => {
    // The importer leaves the cost cell empty when pricing is unavailable.
    const cost = row[head.indexOf('cost_usd')] === '' ? null : num(row, 'cost_usd')
    const turns = num(row, 'turns'), agentMinutes = num(row, 'agent_minutes'), tokens = num(row, 'tokens_total')
    const reuse = at(row, 'reuse_pct') === '' ? null : num(row, 'reuse_pct')
    const started = at(row, 'started')
    const date = started.slice(0, 10)
    const midnight = new Date(date + 'T00:00:00Z')
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) return []
    if (!at(row, 'key').trim() || ![cost ?? 0, turns, agentMinutes, tokens, reuse ?? 0].every(n => Number.isFinite(n) && n >= 0)) return []
    if (!Number.isSafeInteger(turns) || !Number.isSafeInteger(tokens) || (reuse !== null && reuse > 100)) return []
    return [{ key: at(row, 'key'), started, project: at(row, 'project'), name: at(row, 'name'), cost, turns, agentMinutes, tokens, reuse,
      tests: at(row, 'tests'), level: at(row, 'level'), model: at(row, 'model') }]
  })
}

type Worker = { started?: string, turns?: number, tokens?: number, agentMinutes?: number, id: string, agentType?: string, description?: string, model?: string, parentAgentId?: string }
type Activity = { kind?: string, project?: string, title?: string, agents?: Worker[], batch?: string, parent?: string }
type Thread = Task & Activity & { id?: string, snapshots?: Task[] }

// Only a unique transcript can expand an old eight-character ID. Never join chats by title or time.
function threads(tasks: Task[], metadata: string): Thread[] {
  let index: Record<string, Activity> = {}
  try { if (metadata) index = JSON.parse(metadata) || {} } catch { /* The CSVs still work without the index. */ }
  const short = new Map<string, string>()
  const session = (key: string) => key.replace(/-\d+$/, '')
  const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
  for (const id of new Set([...Object.keys(index), ...tasks.map(t => session(t.key))])) {
    if (!uuid.test(id)) continue
    const prefix = id.slice(0, 8)
    short.set(prefix, short.has(prefix) ? '' : id)
  }
  const groups = new Map<string, Task[]>()
  const result: Thread[] = []
  for (const task of tasks) {
    const key = session(task.key)
    const id = key.length === 8 ? short.get(key) : key
    if (!id || (!uuid.test(key) && !Object.hasOwn(index, id))) {
      result.push(task)
      continue
    }
    const group = groups.get(id)
    if (group) group.push(task)
    else groups.set(id, [task])
  }
  for (const [id, group] of groups) {
    // Project moves can leave overlapping snapshots. Keep a single set of counters.
    const [main, ...others] = group.sort((a, b) => b.turns - a.turns || b.tokens - a.tokens)
    const { kind, project, title, batch, parent, agents } = index[id] ?? {}
    const thread: Thread = { ...main, id }
    if (kind === 'chat' || kind === 'child' || kind === 'automated') thread.kind = kind
    if (typeof project === 'string' && project) thread.project = project
    if (typeof title === 'string' && title) thread.name = title
    if (typeof parent === 'string' && parent) thread.parent = parent
    if (kind !== 'chat' && typeof batch === 'string' && /^\d{8}-\d{6}$/.test(batch)) {
      thread.batch = batch
    }
    if (Array.isArray(agents)) {
      const workers = agents.filter(a => a && typeof a.id === 'string' && (!a.model || typeof a.model === 'string'))
      if (workers.length) thread.agents = workers
    }
    if (others.length) thread.snapshots = others
    result.push(thread)
  }
  return result
}

// Also embedded in the standalone board, so this function only uses its arguments.
export function costSummary(tasks: Pick<Task, 'cost'>[]) {
  let total = 0, count = 0
  for (const task of tasks) {
    if (task.cost === null) continue
    total += task.cost
    count++
  }
  return { total: count || !tasks.length ? total : null, average: count ? total / count : null }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const day = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Project colours, in sidebar order; the share card carries a gradient for each.
const PALETTE = ['#5fe08a', '#7c8cff', '#2fd4c0', '#ff8a3d', '#ff6fb5', '#ffd166', '#4cc3ff', '#b26bff']

const LIGHT = 'color-scheme:light;--bg:#f5f5f3;--panel:#fff;--card:#fff;--line:#ebeae6;--line2:#dedcd6;--text:#1d1c1a;--muted:#77756f;--faint:#a9a7a0;--track:#f2f1ed;--segOn:#fff;--tip:#1d1c1a;--tipText:#fff;--ok:#2f7d3b;--okbg:#e8f5e9;--bad:#b4401b;--badbg:#fcebe4;--warn:#946200;--warnbg:#fbf2d7;--nonebg:#f2f1ed;--empty:#eeede9;--tint:.12;--glow:.45;--shadow:0 1px 2px rgba(25,25,15,.05)'
const MONO_CSS = '"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace'

// Dark is the default; light (chosen, or the system's when "system" is chosen) keeps the same layout.
const CSS = `:root{color-scheme:dark;--bg:#060606;--panel:#0c0c0c;--card:linear-gradient(180deg,#0f0f0f,#090909);--line:#1c1c1b;--line2:#262624;--text:#f3f2ee;--muted:#8d8b84;--faint:#5e5c55;--track:#141413;--segOn:#1f1f1d;--tip:#050505;--tipText:#f3f2ee;--ok:#5fe08a;--okbg:#122016;--bad:#ff6b5b;--badbg:#2a1210;--warn:#f1c96b;--warnbg:#2a2412;--nonebg:#161615;--empty:#151514;--tint:.2;--glow:1;--shadow:inset 0 1px 0 rgba(255,255,255,.035),0 20px 50px rgba(0,0,0,.35)}
:root[data-theme=light]{${LIGHT}}
@media (prefers-color-scheme:light){:root[data-theme=system]{${LIGHT}}}
*{box-sizing:border-box}html,body{margin:0}body{background:var(--bg);color:var(--text);font:14px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.num{font-family:${MONO_CSS};font-variant-numeric:tabular-nums;letter-spacing:-.03em}
.sprite{position:absolute;width:0;height:0;overflow:hidden}
.app{display:grid;grid-template-columns:302px minmax(0,1fr);min-height:100vh}
.side{border-right:1px solid var(--line);padding:24px 16px;display:flex;flex-direction:column;gap:2px;position:sticky;top:0;height:100vh}
.brand{display:flex;align-items:center;gap:10px;font:600 15px/1 ${MONO_CSS};padding:0 10px 24px}
.logo{width:28px;height:32px;flex:none}.logo svg{width:100%;height:100%;display:block}
.side-label{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--faint);padding:6px 10px}
#projects{min-height:0;overflow-y:auto}
.nav-line{display:flex;align-items:center;border-radius:10px;min-width:0}
.nav-line:hover,.nav-line.on{background:var(--track)}
.nav-item,.toggle{background:none;color:var(--muted);font:inherit;border:0;cursor:pointer}
.nav-item{flex:1;min-width:0;display:flex;align-items:center;gap:9px;padding:8px 10px 8px 3px;text-align:left}
.nav-item .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.nav-line.on .nav-item,.nav-item:hover,.toggle:hover{color:var(--text)}
.nav-item .n{font:12px ${MONO_CSS};color:var(--muted)}
.indent,.toggle{flex:0 0 24px;width:24px}
.toggle{font:20px/1 sans-serif;height:32px;padding:0}
.toggle[aria-expanded=true]{transform:rotate(90deg)}
.branch{margin:1px 0 5px 12px;border-left:1px solid var(--line2);padding-left:5px;font-size:13px}
.branch .nav-item .name{display:-webkit-box;white-space:normal;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
.branch .nav-item{padding-top:6px;padding-bottom:6px}
.nav-line[data-kind=agent] .name::before,.nav-line[data-kind=child] .name::before{content:"↳ ";color:var(--ok)}
.nav-line[data-kind=agent] .name::before{content:"◇ ";color:#7c8cff}
#projects .side-label{margin-top:20px;border-top:1px solid var(--line);padding-top:18px}
#title{overflow-wrap:anywhere;outline-offset:3px}.top>div:first-child{min-width:0}

.dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--c);box-shadow:0 0 10px var(--c)}
.side-foot{margin-top:auto;display:flex;align-items:center;gap:10px;font-size:12px;color:var(--faint);padding:12px 2px 0 10px;border-top:1px solid var(--line)}.foot-text{flex:1;min-width:0}.foot-sep{width:1px;align-self:stretch;margin:4px 0;background:var(--line)}
.theme{display:grid;place-items:center;width:34px;height:34px;flex:none;border:0;border-radius:9px;background:transparent;color:var(--muted);cursor:pointer}.theme:hover{background:var(--track);color:var(--text)}.theme svg{display:none}.theme[data-choice=system] .i-system,.theme[data-choice=light] .i-light,.theme[data-choice=dark] .i-dark{display:block}
main{padding:26px 32px 56px;min-width:0;max-width:1400px;width:100%;margin:0 auto}
.top{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;margin-bottom:22px;flex-wrap:wrap}
.crumb{color:var(--faint);font-size:13px}.crumb b{color:var(--muted);font-weight:500}
h1{margin:2px 0 0;font-size:26px;font-weight:650;letter-spacing:-.02em}.top p{margin:2px 0 0;color:var(--muted)}
.actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.seg{display:inline-flex;background:var(--track);border:1px solid var(--line);border-radius:12px;padding:3px;flex:none}
.seg button{border:0;background:transparent;color:var(--muted);font:inherit;font-size:13px;padding:6px 12px;border-radius:9px;cursor:pointer}
.seg button.on{background:var(--segOn);color:var(--text);box-shadow:inset 0 1px 0 rgba(255,255,255,.06),0 0 0 1px var(--line2)}
.btn{border:1px solid var(--line2);background:var(--track);color:var(--text);font:inherit;font-size:13px;padding:8px 14px;border-radius:11px;cursor:pointer}.btn:hover{border-color:var(--faint)}
.card{background:var(--card);border:1px solid var(--line);border-radius:22px;box-shadow:var(--shadow)}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px;margin-bottom:14px}
.kpi{padding:18px 20px 0;position:relative;overflow:hidden}
.kpi::after{content:"";position:absolute;left:0;right:0;bottom:0;height:75%;background:radial-gradient(120% 100% at 50% 135%,var(--k),transparent 70%);opacity:var(--tint);pointer-events:none}
.kpi-label{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:13px}
.kpi-label::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--k);box-shadow:0 0 10px var(--k)}
.kpi-value{font-size:30px;margin-top:4px;white-space:nowrap}
.delta{font:12px ${MONO_CSS};margin-left:8px;vertical-align:6px}.up{color:var(--ok)}.down{color:var(--bad)}
.kpi-note{color:var(--faint);font-size:12px}
.spark{display:block;width:calc(100% + 40px);height:58px;margin:10px -20px 0;position:relative;z-index:1}
.glow-line{opacity:calc(var(--glow) * .8)}
.chart-card{padding:22px 24px 18px;margin-bottom:14px}
.chart-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap}
.label{color:var(--muted);font-size:13px}.big{font-size:40px;line-height:1.15;margin-top:2px}
.chart-wrap{position:relative;margin-top:6px}
#stream{display:block;width:100%;height:340px;overflow:visible}
.axis{fill:var(--faint);font:11px ${MONO_CSS}}.base{stroke:var(--line2)}.empty-chart{fill:var(--faint);font-size:13px}
.glow{opacity:calc(var(--glow) * .14)}.top-line{stroke:var(--text);stroke-opacity:.35;fill:none}
.hover-line{stroke:var(--text);stroke-opacity:.5}
.tip{position:absolute;pointer-events:none;background:var(--tip);color:var(--tipText);border:1px solid var(--line2);border-radius:12px;padding:7px 11px;font-size:12px;transform:translate(-50%,calc(-100% - 12px));white-space:nowrap;box-shadow:0 10px 30px rgba(0,0,0,.35)}
.tip-date{opacity:.65}.tip-value{font:600 13px ${MONO_CSS}}
.legend{max-height:124px;overflow:auto;display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
.chip{display:inline-flex;align-items:center;gap:8px;padding:6px 10px;border-radius:10px;background:var(--track);border:1px solid var(--line);color:var(--text);font:inherit;font-size:13px;cursor:pointer}
.chip .x{color:var(--faint)}.chip[aria-pressed=false]{opacity:.45}
.grid2{display:grid;grid-template-columns:minmax(0,1.45fr) minmax(340px,1fr);gap:14px;align-items:start}
.list{padding:20px 0 6px;margin-bottom:14px;overflow:hidden}
.list-head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:0 22px 14px}
h3{margin:0;font-size:15px;font-weight:600}h3 .n{color:var(--faint);font-weight:400;margin-left:4px}
.search{display:flex;align-items:center;gap:8px;background:var(--track);border:1px solid var(--line);border-radius:10px;padding:6px 10px;width:220px;color:var(--faint)}
.search input{border:0;outline:0;background:transparent;color:var(--text);font:inherit;font-size:13px;width:100%}
.table-wrap{overflow:auto;max-height:55vh}
thead th{position:sticky;top:0;background:var(--panel);z-index:1}
button.task{background:none;color:inherit;font:inherit;cursor:pointer;border:none;padding:0;text-align:left;display:block;width:100%}
button.task:hover{color:var(--ok)}
.detail td{white-space:normal;background:var(--panel);padding:10px 24px 12px 38px;overflow-wrap:anywhere}
.detail .sub,.name .sub{color:var(--muted)}
.detail summary{cursor:pointer;padding:6px 0}
.detail .stats{font:12px ${MONO_CSS};color:var(--muted);margin-left:10px}
.detail .run{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px}
table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;font-weight:400;color:var(--faint);font-size:12px;padding:0 10px 10px;white-space:nowrap}
th:first-child,td:first-child{padding-left:22px}th:last-child,td:last-child{padding-right:22px}
td{padding:11px 10px;border-top:1px solid var(--line);white-space:nowrap;vertical-align:middle}
th.r,td.r{text-align:right}
td.name{white-space:normal;min-width:140px;width:100%;max-width:0}.task{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.sub{font-size:12px;color:var(--faint)}
.bar{height:3px;border-radius:2px;margin-top:6px;background:linear-gradient(90deg,var(--c),transparent)}
.pill{display:inline-flex;align-items:center;gap:6px;font-size:12px;padding:3px 9px;border-radius:999px;background:var(--nonebg);color:var(--muted)}
.pill i{width:6px;height:6px;border-radius:50%;background:currentColor}
.pill.ok{background:var(--okbg);color:var(--ok)}.pill.bad{background:var(--badbg);color:var(--bad)}.pill.warn{background:var(--warnbg);color:var(--warn)}
td.empty{text-align:center;color:var(--faint);padding:32px}
.heat{padding:20px 22px}.heat .sub{margin:2px 0 14px}
#heat{display:block;width:100%;height:auto}.cell-empty{fill:var(--empty)}.glow-cell{opacity:calc(var(--glow) * .45)}.day{fill:var(--faint);font:12px ${MONO_CSS}}
.heroes{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:20px}.hero-label{display:flex;align-items:center;gap:7px;color:var(--muted);font-size:12px}.hero-label i{font-style:normal;font-size:11px}.hero-value{font-size:30px;margin-top:4px;white-space:nowrap}.hero-sub{font-size:12px;color:var(--faint);margin-top:2px}.hero-sub b{color:var(--ok);font-weight:500;margin-right:6px}
#facts{margin-top:16px}.fact{display:flex;justify-content:space-between;gap:12px;padding:11px 0;border-top:1px solid var(--line);color:var(--muted)}.fact .num{color:var(--text)}
footer{color:var(--faint);font-size:12px;margin-top:22px}
dialog{border:1px solid var(--line);border-radius:18px;padding:0;background:var(--panel);color:var(--text);box-shadow:0 24px 70px rgba(0,0,0,.4);width:min(840px,92vw)}
dialog::backdrop{background:rgba(0,0,0,.55)}
.dlg-head{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid var(--line)}
.dlg-actions{display:flex;gap:8px}.dlg-body{padding:18px}.dlg-body svg{width:100%;height:auto;display:block;border-radius:12px}
@media (max-width:1260px){.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:1100px){.grid2{grid-template-columns:minmax(0,1fr)}}
@media (max-width:860px){.app{grid-template-columns:minmax(0,1fr)}.side{position:static;height:auto;flex-direction:row;flex-wrap:wrap;align-items:center;border-right:0;border-bottom:1px solid var(--line)}
.side-label,.foot-text,.foot-sep{display:none}.side-foot{margin:0 0 0 auto;padding:0;border:0}.brand{padding:2px 10px}#projects{order:3;max-height:34vh;overflow:auto;width:100%}#projects .side-label{display:block}
main{padding:16px}.search{width:160px}.big{font-size:32px}}
@media (max-width:700px){
.table-wrap table,.table-wrap tbody{display:block}thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
tbody tr:not([hidden]){border-top:1px solid var(--line);display:flex;flex-wrap:wrap;align-items:center;padding:12px 16px;gap:8px 14px}
tbody tr td,tbody tr td:first-child,tbody tr td:last-child{padding:0;border:0;font-size:12px}
td.name{flex:0 0 100%;max-width:100%}.task{font-size:14px;white-space:normal;overflow-wrap:anywhere}
td.num::before{display:block;content:attr(data-label);color:var(--muted);font:11px/1.6 Inter,sans-serif;text-align:left}
.detail td{min-width:0;width:100%}td.r{text-align:left}.detail .stats{margin-left:0;display:block}
}
@media (max-width:520px){.kpis{gap:8px}.kpi{padding:12px 12px 0}.kpi-value{font-size:20px;white-space:normal}.delta{font-size:10px;vertical-align:3px;margin-left:4px}.kpi-note{font-size:11px}.spark{height:30px}
.top .actions{width:100%;justify-content:space-between}.list-head{flex-wrap:wrap}.search{width:100%}.seg button{padding:6px 9px}}`

// The page draws itself from the JSON block: project picker, period, charts and table need no reload.
// Names only ever reach the page as text (textContent), never as HTML.
const APP = `(function () {
  var D = JSON.parse(document.getElementById('board-data').textContent)
  var names = [], now = D.now, DAY = 86400000, NS = 'http://www.w3.org/2000/svg'
  var state = { metric: 'time', q: '', period: 7, hidden: Object.create(null) }
  var opened = new Set()
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  var PALETTE = ${JSON.stringify(PALETTE)}
  // Each KPI its own colour pair, apart from the project colours: the line runs from one to the other.
  var KPI = [['sessions', '#4cc3ff', '#7c8cff'], ['time', '#2fd4c0', '#5fe08a'], ['cost', '#ffd166', '#ff8a3d'], ['tokens', '#ff6fb5', '#b26bff']]
  function byId(id) { return document.getElementById(id) }
  function h(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e }
  function svg(tag, attrs, parent) { var e = document.createElementNS(NS, tag); for (var k in attrs) e.setAttribute(k, attrs[k]); if (parent) parent.append(e); return e }
  function two(n) { return (n < 10 ? '0' : '') + n }
  function dayKey(ms) { var d = new Date(ms); return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) }
  // claude-opus-5-5 reads as Opus 5.5; a trailing date in the id is dropped.
  function modelName(m) { var p = m.replace(/^claude-/, '').split('-'); return p[0] ? p[0][0].toUpperCase() + p[0].slice(1) + (p.length > 1 ? '\\u00a0' + p.slice(1).filter(function (x) { return x.length < 3 }).join('.') : '') : '' }
  function shortDate(key) { return MONTHS[+key.slice(5, 7) - 1] + ' ' + +key.slice(8, 10) }
  function dur(min) { return min < 60 ? min + 'm' : Math.floor(min / 60) + 'h ' + (min % 60) + 'm' }
  function time(ms) { var s = Math.round(ms / 1000); return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm ' + (s % 60) + 's' : dur(Math.round(s / 60)) }
  function tok(n) { return n < 1000 ? String(Math.round(n)) : n < 1e6 ? +(n / 1e3).toFixed(1) + 'k' : +(n / 1e6).toFixed(1) + 'M' }
  function money(n) { return n === null ? 'Unknown' : '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's') }
  function add(a, b) { return a + b }
  var METRICS = {
    sessions: { label: 'Threads', pick: function () { return 1 }, fmt: String },
    time: { label: 'Agent time', pick: function (t) { return t.agentMinutes * 60000 }, fmt: time },
    cost: { label: 'Known cost', pick: function (t) { return t.cost ?? 0 }, fmt: money },
    tokens: { label: 'Tokens', pick: function (t) { return t.tokens }, fmt: tok }
  }
  function total(list, pick) { return list.map(pick).reduce(add, 0) }
  var costSummary = ${costSummary.toString()}
  function metricTotal(list, metric) {
    if (metric === METRICS.sessions && isOverview()) return threadCount(list)
    if (state.node.kind === 'agent' && !state.node.rows.length) return null
    return metric === METRICS.cost ? costSummary(list).total : total(list, metric.pick)
  }
  function colorOf(name) { return PALETTE[colors.indexOf(name) % PALETTE.length] }
  function first(list) { return list.reduce(function (m, t) { return !m || t.started < m ? t.started : m }, '') }
  // Days the chosen period covers; "All" reaches back to the first session on screen.
  function span() {
    if (state.period) return state.period
    var f = first(D.tasks)
    return f ? Math.max(7, Math.round((Date.parse(dayKey(now)) - Date.parse(f.slice(0, 10))) / DAY) + 1) : 30
  }
  function days(n) {
    var date = new Date(now), out = []
    date.setHours(12, 0, 0, 0)
    for (var i = 0; i < n; i++) { out.push(dayKey(date)); date.setDate(date.getDate() - 1) }
    return out.reverse()
  }
  function inDays(list, keys) { return list.filter(function (t) { return keys.indexOf(t.started.slice(0, 10)) >= 0 }) }
  function perDay(list, keys, pick) { return keys.map(function (k) { return total(list.filter(function (t) { return t.started.slice(0, 10) === k }), pick) }) }
  function avg(values, r) { return values.map(function (_, i) { var a = values.slice(Math.max(0, i - r), i + r + 1); return a.reduce(add, 0) / a.length }) }
  // Monotone cubic through the points (as d3's curveMonotoneX): flat at peaks and valleys, never past a point.
  function smooth(p) {
    var n = p.length, m = [], d = 'M' + p[0][0].toFixed(1) + ',' + p[0][1].toFixed(1)
    function slope(i) { return (p[i + 1][1] - p[i][1]) / (p[i + 1][0] - p[i][0]) }
    if (n < 3) return n < 2 ? d : d + 'L' + p[1][0].toFixed(1) + ',' + p[1][1].toFixed(1)
    for (var i = 1; i < n - 1; i++) {
      var s0 = slope(i - 1), s1 = slope(i)
      m[i] = (Math.sign(s0) + Math.sign(s1)) * Math.min(Math.abs(s0), Math.abs(s1), Math.abs(s0 + s1) / 4) || 0
    }
    m[0] = (3 * slope(0) - m[1]) / 2; m[n - 1] = (3 * slope(n - 2) - m[n - 2]) / 2
    for (i = 0; i < n - 1; i++) {
      var dx = (p[i + 1][0] - p[i][0]) / 3
      d += 'C' + (p[i][0] + dx).toFixed(1) + ',' + (p[i][1] + m[i] * dx).toFixed(1) + ' ' + (p[i + 1][0] - dx).toFixed(1) + ',' + (p[i + 1][1] - m[i + 1] * dx).toFixed(1) + ' ' + p[i + 1][0].toFixed(1) + ',' + p[i + 1][1].toFixed(1)
    }
    return d
  }
  function gradient(parent, id, x2, y2, stops) {
    var g = svg('linearGradient', { id: id, gradientUnits: 'userSpaceOnUse', x1: 0, y1: 0, x2: x2, y2: y2 }, parent)
    stops.forEach(function (s) { svg('stop', { offset: s[0], 'stop-color': s[1], 'stop-opacity': s[2] }, g) })
  }
  function blur(parent, id, sd) { svg('feGaussianBlur', { stdDeviation: sd }, svg('filter', { id: id, x: '-20%', y: '-50%', width: '140%', height: '200%' }, parent)) }

  function node(kind, label, rows) {
    return { kind: kind, label: label, rows: rows, children: [] }
  }

  // A worker is a breakdown of the parent row. Only independent sessions enter the totals.
  function addWorkers(host, t) {
    var workers = new Map()
    ;(t.agents || []).forEach(function (a) {
      var label = a.description || a.agentType || 'Subagent ' + a.id.slice(0, 8)
      var row = { name: label, project: t.project, model: a.model || '', level: 'import', cost: null,
        started: a.started || t.started, turns: a.turns, tokens: a.tokens, agentMinutes: a.agentMinutes }
      var measured = typeof a.started === 'string' && [a.turns, a.tokens, a.agentMinutes].every(function (n) { return Number.isFinite(n) && n >= 0 })
      var worker = node('agent', label, measured ? [row] : [])
      worker.owner = t
      workers.set(a.id, worker)
    })
    ;(t.agents || []).forEach(function (a) {
      var worker = workers.get(a.id), parent = workers.get(a.parentAgentId) || host
      for (var p = parent; p; p = p.above) if (p === worker) { parent = host; break }
      worker.above = parent
      parent.children.push(worker)
    })
  }

  function navigation() {
    var ordered = D.tasks.slice().sort(function (a, b) { return b.started.localeCompare(a.started) })
    var owners = new Map(), projects = new Map()
    var home = node('home', 'All projects', []), benchmarks = node('benchmarks', 'Benchmarks', [])
    var automated = node('automated', 'Automated runs', []), other = node('other', 'Unassigned', [])
    ordered.forEach(function (t) {
      if (t.batch) { benchmarks.rows.push(t); return }
      if (t.id) owners.set(t.id, t)
      t.node = node('chat', t.name || 'Chat · ' + t.started, [t])
    })
    ordered.forEach(function (t) {
      if (t.batch) return
      var path = [], seen = new Set(), current = t
      while (current && !seen.has(current)) {
        seen.add(current); path.push(current)
        if (!current.parent) break
        current = owners.get(current.parent)
      }
      var root = current && !current.parent && current.kind === 'chat' ? current : null
      if (!root) {
        var section = !t.parent && t.kind === 'automated' ? automated : other
        section.rows.push(t); section.children.push(t.node)
        t.workspace = t.project; t.project = section.label
        t.node.kind = 'session'
        t.node.label = t.name || 'Session · ' + t.started + ' · ' + t.key.slice(0, 8)
      } else {
        t.root = root; t.project = root.project
        home.rows.push(t)
        if (!projects.has(t.project)) projects.set(t.project, node('project', t.project, []))
        var project = projects.get(t.project)
        project.rows.push(t)
        if (root === t) project.children.push(t.node)
        else {
          t.node.kind = 'child'
          path[1].node.children.push(t.node)
          path.slice(1).forEach(function (p) { p.node.rows.push(t) })
        }
      }
      addWorkers(t.node, t)
    })
    var groups = new Map()
    benchmarks.rows.forEach(function (t) {
      var owner = owners.get(t.parent), key = t.batch + '/' + (t.parent || '')
      t.workspace = t.project; t.project = owner ? owner.project : 'Benchmark runs'
      if (!groups.has(key)) {
        var b = t.batch
        var batch = node('batch', 'Benchmark · ' + b.slice(0,4) + '-' + b.slice(4,6) + '-' + b.slice(6,8) + ' ' + b.slice(9,11) + ':' + b.slice(11,13) + ':' + b.slice(13), [])
        groups.set(key, batch); benchmarks.children.push(batch)
        if (owner) owner.node.children.push(batch)
      }
      var group = groups.get(key)
      t.node = node('run', t.workspace, [t])
      t.group = group; group.rows.push(t); group.children.push(t.node)
      addWorkers(t.node, t)
    })
    return { home: home, projects: Array.from(projects.values()), more: [benchmarks, automated, other, node('all', 'All activity', ordered)] }
  }

  function threadCount(list) { return new Set(list.map(function (t) { return t.root || t })).size }
  function isOverview() { return state.node.kind === 'home' || state.node.kind === 'project' }
  function scope() { return state.node.rows }
  function select(item) {
    state.node = item
    state.hidden = Object.create(null); state.q = byId('q').value = ''
    if (item.children.length) opened.add(item)
    render()
    window.scrollTo(0, 0)
  }

  function sidebar() {
    var nav = byId('projects'), scroll = nav.scrollTop, focus = document.activeElement
    var keys = days(span()), active = new Set(inDays(D.tasks, keys))
    nav.textContent = ''
    function visible(item) {
      return item === tree.home || item === state.node || (item.owner ? active.has(item.owner) || inDays(item.rows, keys).length : item.rows.some(function (t) { return active.has(t) }))
    }
    function entry(parent, item) {
      if (!visible(item)) return
      var children = item.children.filter(visible), expanded = opened.has(item)
      var line = h('div', 'nav-line' + (state.node === item ? ' on' : ''))
      line.dataset.kind = item.kind
      var label = h('button', 'nav-item')
      label.type = 'button'; label.title = item.label
      if (state.node === item) label.setAttribute('aria-current', 'page')
      if (children.length) {
        var toggle = h('button', 'toggle', '›')
        toggle.type = 'button'
        toggle.setAttribute('aria-expanded', String(expanded))
        toggle.setAttribute('aria-label', (expanded ? 'Collapse ' : 'Expand ') + item.label)
        toggle.onclick = function () {
          if (expanded) opened.delete(item); else opened.add(item)
          sidebar()
        }
        line.append(toggle)
      } else line.append(h('span', 'indent'))
      if (item.kind === 'project') {
        var dot = h('span', 'dot'); dot.style.setProperty('--c', colorOf(item.label)); label.append(dot)
      }
      label.append(h('span', 'name', item.label))
      var amount = children.length
      if (item.kind === 'home' || item.kind === 'project') amount = threadCount(inDays(item.rows, keys))
      if (item.kind === 'all') amount = active.size
      if (amount) label.append(h('span', 'n', String(amount)))
      label.onclick = function () { select(item) }
      line.append(label); parent.append(line)
      if (toggle && focus === item.toggle) toggle.focus({ preventScroll: true })
      if (focus === item.labelButton) label.focus({ preventScroll: true })
      item.toggle = toggle; item.labelButton = label
      if (expanded && children.length) {
        var group = h('div', 'branch'); parent.append(group)
        children.forEach(function (child) { entry(group, child) })
      }
    }
    entry(nav, tree.home)
    tree.projects.forEach(function (project) { entry(nav, project) })
    if (tree.more.some(visible)) nav.append(h('div', 'side-label', 'More activity'))
    tree.more.forEach(function (item) { entry(nav, item) })
    nav.scrollTop = scroll
  }

  function header() {
    var list = inDays(scope(), days(span())), item = state.node
    var workers = list.reduce(function (a, t) { return a + (t.agents || []).length }, 0)
    var overview = isOverview(), single = ['chat', 'child', 'agent', 'session', 'run'].includes(item.kind)
    var bench = item.kind === 'benchmarks' || item.kind === 'batch'
    var firstMetric = METRICS.sessions
    firstMetric.label = overview ? 'Threads' : single ? 'Turns' : bench ? 'Runs' : 'Sessions'
    firstMetric.pick = single ? function (t) { return t.turns } : function () { return 1 }
    byId('crumb').textContent = ({chat: 'Thread', child: 'Subchat', agent: 'Subagent', run: 'Benchmark run', batch: 'Benchmark series'})[item.kind] || 'Projects'
    byId('title').textContent = item.label
    var note = [overview ? plural(threadCount(list), 'thread') : single ? (item.owner || item.rows[0]).project : plural(list.length, bench ? 'run' : 'session'),
      overview && list.length > threadCount(list) && plural(list.length - threadCount(list), 'subchat'),
      workers && plural(workers, 'subagent')].filter(Boolean).join(' · ')
    if (item.kind === 'agent') note += item.rows.length ? ' · Included in thread totals' : ' · No separate usage recorded'
    byId('subtitle').textContent = note
    byId('list-title').textContent = overview ? 'Threads' : item.kind === 'benchmarks' ? 'Benchmark series' : 'Activity'
    byId('item').textContent = overview ? 'Thread' : item.kind === 'benchmarks' ? 'Series' : 'Activity'
  }


  function sparkline(values, i, k) {
    var W = 300, H = 58, s = svg('svg', { viewBox: '0 0 300 58', preserveAspectRatio: 'none', 'class': 'spark', 'aria-hidden': 'true' })
    var vals = values.length > 14 ? avg(values, 2) : values, max = Math.max.apply(null, vals.concat([0]))
    if (max <= 0) return s
    var defs = svg('defs', {}, s)
    gradient(defs, 'kl' + i, W, 0, [[0, k[1], 1], [1, k[2], 1]])
    gradient(defs, 'kf' + i, 0, H, [[0, k[2], .38], [1, k[1], 0]])
    blur(defs, 'kg' + i, 5)
    var line = smooth(vals.map(function (v, j) { return [j * W / Math.max(1, vals.length - 1), H - 6 - v / max * (H - 16)] }))
    svg('path', { d: line + 'L' + W + ',' + H + 'L0,' + H + 'Z', fill: 'url(#kf' + i + ')' }, s)
    svg('path', { d: line, fill: 'none', stroke: 'url(#kl' + i + ')', 'stroke-width': 2, filter: 'url(#kg' + i + ')', 'class': 'glow-line', 'vector-effect': 'non-scaling-stroke' }, s)
    svg('path', { d: line, fill: 'none', stroke: 'url(#kl' + i + ')', 'stroke-width': 1.8, 'vector-effect': 'non-scaling-stroke' }, s)
    return s
  }

  function kpis() {
    var list = scope(), n = span(), keys = days(n), wrap = byId('kpis'); wrap.textContent = ''
    var cur = inDays(list, keys), prev = state.period ? inDays(list, days(2 * n).slice(0, n)) : []
    KPI.forEach(function (k, i) {
      var M = METRICS[k[0]], v = metricTotal(cur, M), p = metricTotal(prev, M)
      var card = h('div', 'card kpi'), value = h('div', 'kpi-value num', v === null ? 'Unknown' : M.fmt(v)); card.style.setProperty('--k', k[2])
      if (v !== null && p > 0) { var pct = Math.round((v - p) / p * 100); value.append(h('span', 'delta ' + (pct >= 0 ? 'up' : 'down'), (pct >= 0 ? '↑' : '↓') + Math.abs(pct) + '%')) }
      var note = !state.period ? 'all time' : v !== null && p > 0 ? 'vs previous ' + n + ' days' : 'last ' + n + ' days'
      var series = M === METRICS.sessions && isOverview() ? keys.map(function (day) { return threadCount(inDays(list, [day])) }) : perDay(list, keys, M.pick)
      card.append(h('div', 'kpi-label', M.label), value, h('div', 'kpi-note', note), sparkline(series, i, k))
      wrap.append(card)
    })
  }

  function chart() {
    var list = scope(), n = span(), keys = days(n), M = METRICS[state.metric], box = byId('stream'), tip = byId('tip'); tip.hidden = true
    var W = Math.max(320, Math.round(box.getBoundingClientRect().width) || 900), H = 340, top = 66, base = 282
    box.setAttribute('viewBox', '0 0 ' + W + ' ' + H); box.textContent = ''; box.onmousemove = box.onmouseleave = null
    var defs = svg('defs', {}, box); blur(defs, 'sglow', 10)
    var shown = names
    var projects = shown.filter(function (p) { return !state.hidden[p] })
    var cur = inDays(list, keys).filter(function (t) { return !state.hidden[t.project] })
    byId('chart-sub').textContent = M.label + (state.period ? ', last ' + n + ' days' : ', all time')
    var selectedTotal = metricTotal(cur, M)
    byId('chart-total').textContent = selectedTotal === null ? 'Unknown' : M.fmt(selectedTotal)
    legend(shown)
    var x = function (i) { return n > 1 ? i * W / (n - 1) : W / 2 }
    svg('line', { x1: 0, x2: W, y1: base + 22, y2: base + 22, 'class': 'base' }, box)
    for (var w = 0, step = Math.max(1, Math.ceil(n / 6)); w < n; w += step) svg('text', { x: x(w), y: H - 6, 'class': 'axis', 'text-anchor': w ? 'middle' : 'start' }, box).textContent = shortDate(keys[w])
    var raw = projects.map(function (p) { return perDay(cur.filter(function (t) { return t.project === p }), keys, M.pick) })
    // Real day values: the curve passes through them, nothing is spread to neighbouring days.
    var layers = raw
    var totals = keys.map(function (_, i) { return layers.reduce(function (a, r) { return a + r[i] }, 0) })
    var max = Math.max.apply(null, totals.concat([0]))
    if (max <= 0) {
      var message = state.node.kind === 'agent' && !state.node.rows.length ? 'No separate usage recorded' : 'No activity in this period'
      if (cur.length) message = selectedTotal === null ? 'No known prices in this period' : M.label + ' totals ' + M.fmt(selectedTotal)
      svg('text', { x: W / 2, y: (top + base) / 2, 'text-anchor': 'middle', 'class': 'empty-chart' }, box).textContent = message
      return
    }
    var dayHasPrice = new Map()
    if (M === METRICS.cost) cur.forEach(function (t) {
      var day = t.started.slice(0, 10)
      dayHasPrice.set(day, dayHasPrice.get(day) || t.cost !== null)
    })
    var y = function (v) { return base - v / max * (base - top) }, acc = keys.map(function () { return 0 }), shapes = []
    layers.forEach(function (r, li) {
      var lower = acc, upper = acc.map(function (a, i) { return a + r[i] }), c = colorOf(projects[li]); acc = upper
      gradient(defs, 'sf' + li, 0, base, [[0, c, .95], [1, c, .55]])
      var up = smooth(upper.map(function (v, i) { return [x(i), y(v)] })), low = smooth(lower.map(function (v, i) { return [x(i), y(v)] }).reverse())
      shapes.push({ d: up + 'L' + low.slice(1) + 'Z', fill: 'url(#sf' + li + ')', top: up })
    })
    var last = shapes[shapes.length - 1]
    svg('path', { d: last.top + 'L' + W + ',' + base + 'L0,' + base + 'Z', fill: '#5fe08a', filter: 'url(#sglow)', 'class': 'glow' }, box)
    shapes.forEach(function (s) { svg('path', { d: s.d, fill: s.fill }, box) })
    svg('path', { d: last.top, 'class': 'top-line', 'stroke-width': 1.2 }, box)
    // One dot per session on the axis, at its hour of the day.
    cur.forEach(function (t) {
      var k = keys.indexOf(t.started.slice(0, 10)), hour = (+t.started.slice(11, 13) || 12) / 24
      svg('circle', { cx: Math.min(W - 4, Math.max(4, x(k) + (hour - .5) * W / n)), cy: base + 22, r: 3.2, fill: colorOf(t.project) }, box)
    })
    var hover = svg('line', { y1: top - 12, y2: base, 'class': 'hover-line', visibility: 'hidden' }, box)
    box.onmousemove = function (e) {
      var r = box.getBoundingClientRect(), i = Math.max(0, Math.min(n - 1, Math.round((e.clientX - r.left) / r.width * (n - 1))))
      hover.setAttribute('x1', x(i)); hover.setAttribute('x2', x(i)); hover.setAttribute('visibility', 'visible')
      tip.textContent = ''; tip.append(h('div', 'tip-date', shortDate(keys[i])), h('div', 'tip-value', M.fmt(dayHasPrice.get(keys[i]) === false ? null : totals[i])))
      tip.style.left = x(i) / W * r.width + 'px'; tip.style.top = y(totals[i]) / H * r.height + 'px'; tip.hidden = false
    }
    box.onmouseleave = function () { hover.setAttribute('visibility', 'hidden'); tip.hidden = true }
  }

  function legend(shown) {
    var box = byId('legend'); box.textContent = ''
    if (shown.length < 2) return
    shown.forEach(function (p) {
      var b = h('button', 'chip'), d = h('span', 'dot'); b.type = 'button'; b.setAttribute('aria-pressed', String(!state.hidden[p])); d.style.setProperty('--c', colorOf(p))
      b.append(d, document.createTextNode(p), h('span', 'x', state.hidden[p] ? '+' : '×'))
      b.addEventListener('click', function () { state.hidden[p] = !state.hidden[p]; chart(); card() })
      box.append(b)
    })
  }

  function pill(text) {
    var kind = /passed/.test(text) ? 'ok' : /failed/.test(text) ? 'bad' : /stale/.test(text) ? 'warn' : ''
    var p = h('span', 'pill ' + kind); p.append(h('i'), document.createTextNode(text || 'not run')); return p
  }

  function stats(t) {
    return h('span', 'stats', time(t.agentMinutes * 60000) + ' · ' + money(t.cost) + ' · ' + tok(t.tokens) + ' tokens · ' + plural(t.turns, 'turn'))
  }
  function snapshots(box, t) {
    if (!t.snapshots) return
    box.append(h('div', 'sub', 'Only the snapshot with the most turns is counted.'))
    t.snapshots.forEach(function (s) { var line = h('div', 'run', s.project); line.append(stats(s)); box.append(line) })
  }
  function summary(item, keys) {
    var rows = inDays(item.rows, keys)
    if (!rows.length) return
    var main = item.rows[0]
    return { name: item.label, node: item, project: main.project, started: first(rows), model: main.model,
      turns: total(rows, function (t) { return t.turns }), agentMinutes: total(rows, function (t) { return t.agentMinutes }),
      tokens: total(rows, METRICS.tokens.pick), cost: costSummary(rows).total, tests: main.tests, level: main.level,
      snapshots: main.snapshots, runs: item.kind === 'batch' && rows.length, agents: main.agents }
  }

  function table() {
    var body = byId('rows'), q = state.q.trim().toLowerCase(), keys = days(span())
    body.textContent = ''; body.closest('.table-wrap').scrollTop = 0
    var item = state.node, rows = inDays(scope(), keys), list
    if (isOverview() || item.kind === 'all' || item.kind === 'benchmarks') {
      var groups = new Set(rows.map(function (t) { return t.group || (t.root || t).node }))
      list = Array.from(groups, function (n) { return summary(n, keys) })
    } else list = rows
    function matches(n) {
      return n.label.toLowerCase().includes(q) || n.children.some(matches)
    }
    if (q) list = list.filter(function (t) {
      return [t.name, t.project, t.workspace, modelName(t.model || '')].join(' ').toLowerCase().includes(q) || (t.node && matches(t.node))
    })
    list.sort(function (a, b) { return b.started.localeCompare(a.started) })
    byId('count').textContent = String(list.length)
    if (!list.length) {
      var text = !D.tasks.length ? 'No sessions yet. The band records a session after its first turn.' : 'No activity in this period.'
      if (item.kind === 'agent' && !item.rows.length) text = 'Separate usage is unavailable for this subagent.'
      if (item === tree.home && D.tasks.length && !rows.length) text = 'No confirmed chats in this period. See More activity for other sessions.'
      var tr = h('tr'), td = h('td', 'empty', q ? 'No matching activity.' : text)
      td.colSpan = 6; tr.append(td); body.append(tr); return
    }
    var max = Math.max.apply(null, list.map(function (t) { return t.agentMinutes })) || 1
    list.forEach(function (t) {
      var tr = h('tr'), name = h('td', 'name'), bar = h('div', 'bar'), tests = h('td')
      var parts = [t.project, shortDate(t.started.slice(0, 10)) + ', ' + t.started.slice(11), t.model && modelName(t.model)]
      if (t.agents) parts.push(plural(t.agents.length, 'subagent'))
      if (t.runs) parts.push(plural(t.runs, 'run'))
      if (t.node && t.node.kind === 'child') parts.push('Subchat')
      var link = t.node && t.node !== state.node
      var task = h(link ? 'button' : 'div', 'task', t.node ? t.node.label : t.name)
      if (link) {
        task.type = 'button'
        task.onclick = function () {
          openPath(t.node)
          select(t.node)
          byId('title').focus()
        }
      }
      task.title = task.textContent; bar.style.setProperty('--c', colorOf(t.project)); bar.style.width = Math.max(4, t.agentMinutes / max * 100) + '%'
      name.append(task, h('div', 'sub', parts.filter(Boolean).join(' · ')), bar)
      tests.append(t.runs || !t.tests && t.level === 'import' ? h('span', 'sub', '–') : pill(t.tests))
      tr.append(name, h('td', 'r num', time(t.agentMinutes * 60000)), h('td', 'r num', money(t.cost)), h('td', 'r num', tok(t.tokens)), h('td', 'r num', String(t.turns)), tests)
      for (var i = 1; i < 5; i++) tr.cells[i].dataset.label = byId('item').parentNode.cells[i].textContent
      body.append(tr)
      if (t.snapshots) {
        var row = h('tr', 'detail'), box = h('td'), group = h('details')
        box.colSpan = 6; group.append(h('summary', '', 'Other saved snapshots · excluded from totals'))
        snapshots(group, t); box.append(group); row.append(box); body.append(row)
      }
    })
  }

  // Thermal ramp: a quiet indigo for a little agent time, through red to yellow for the most.
  var HEAT = [[0, [58, 48, 120]], [.4, [150, 45, 112]], [.65, [235, 72, 58]], [.85, [255, 140, 60]], [1, [255, 214, 102]]]
  function heatColor(a) {
    for (var i = 1; i < HEAT.length; i++) if (a <= HEAT[i][0]) {
      var lo = HEAT[i - 1], hi = HEAT[i], t = (a - lo[0]) / (hi[0] - lo[0])
      return 'rgb(' + lo[1].map(function (c, j) { return Math.round(c + (hi[1][j] - c) * t) }).join(',') + ')'
    }
    return 'rgb(255,214,102)'
  }
  function hex(cx, cy, r) {
    var d = ''
    for (var k = 0; k < 6; k++) { var a = Math.PI / 3 * k - Math.PI / 2; d += (k ? 'L' : 'M') + (cx + r * Math.cos(a)).toFixed(1) + ',' + (cy + r * Math.sin(a)).toFixed(1) }
    return d + 'Z'
  }

  // The last 12 weeks as a honeycomb: a column per week, a row per weekday, the colour is the day's agent time.
  function heat() {
    var s = byId('heat'), list = scope(), keys = days(84), vals = perDay(list, keys, METRICS.time.pick), max = Math.max.apply(null, vals.concat([0]))
    var r = 17, w = Math.sqrt(3) * r, left = 44, top = r + 2, firstDow = new Date(keys[0] + 'T12:00').getDay(), cols = Math.ceil((84 + firstDow) / 7); s.textContent = ''
    blur(svg('defs', {}, s), 'hglow', 6)
    var cells = keys.map(function (k, i) {
      var pos = i + firstDow, row = pos % 7
      return { k: k, v: vals[i], a: max ? vals[i] / max : 0, cx: left + Math.floor(pos / 7) * w + (row % 2 ? w / 2 : 0), cy: top + row * r * 1.5 }
    })
    cells.forEach(function (c) { if (c.a > .6) svg('path', { d: hex(c.cx, c.cy, r), fill: heatColor(c.a), filter: 'url(#hglow)', 'class': 'glow-cell' }, s) })
    cells.forEach(function (c) {
      var p = svg('path', c.v ? { d: hex(c.cx, c.cy, r - 2), fill: heatColor(c.a) } : { d: hex(c.cx, c.cy, r - 2), 'class': 'cell-empty' }, s)
      svg('title', {}, p).textContent = shortDate(c.k) + ': ' + (c.v ? time(c.v) : 'no session')
    })
    ;['Mon', 'Wed', 'Fri'].forEach(function (d, i) { svg('text', { x: 0, y: top + (1 + 2 * i) * r * 1.5 + 4, 'class': 'day' }, s).textContent = d })
    // Legend: the ramp from less to more, under the right edge.
    var right = left + cols * w + w / 2, ly = top + 6 * r * 1.5 + r + 20
    var end = right - 40
    svg('text', { x: end - 4 * 15 - 14, y: ly + 4, 'text-anchor': 'end', 'class': 'day' }, s).textContent = 'Less'
    ;[.1, .3, .55, .8, 1].forEach(function (a, i) { svg('path', { d: hex(end - (4 - i) * 15, ly, 6.5), fill: heatColor(a) }, s) })
    svg('text', { x: right, y: ly + 4, 'text-anchor': 'end', 'class': 'day' }, s).textContent = 'More'
    s.setAttribute('viewBox', '0 0 ' + Math.ceil(right + 2) + ' ' + Math.ceil(ly + 10))
    // Two heroes from the same twelve weeks: on how many days agents worked, and the run of days up to today.
    var active = vals.filter(function (v) { return v > 0 }).length, run = 0, longest = 0, streak = 0
    vals.forEach(function (v) { run = v > 0 ? run + 1 : 0; longest = Math.max(longest, run) })
    for (var j = vals[83] > 0 ? 83 : 82; j >= 0 && vals[j] > 0; j--) streak++
    byId('h-active').textContent = String(active)
    var share = byId('h-active-sub'); share.textContent = ''; share.append(h('b', '', Math.round(active / 84 * 100) + '%'), document.createTextNode('of the last 84 days'))
    byId('h-streak').textContent = plural(streak, 'day')
    byId('h-streak-sub').textContent = 'longest ' + plural(longest, 'day')
    var cur = inDays(list, days(span())), byDay = {}, best = null
    cur.forEach(function (t) { var k = t.started.slice(0, 10); byDay[k] = (byDay[k] || 0) + t.agentMinutes; if (!best || t.agentMinutes > best.agentMinutes) best = t })
    var busiest = Object.keys(byDay).sort(function (a, b) { return byDay[b] - byDay[a] })[0], facts = byId('facts'); facts.textContent = ''
    if (isOverview()) {
      var groups = new Set(cur.map(function (t) { return t.root.node })), range = days(span())
      cur = Array.from(groups, function (n) { return summary(n, range) })
      best = cur.reduce(function (a,b) { return !a || b.agentMinutes > a.agentMinutes ? b : a }, null)
    }
    var averageCost = costSummary(cur).average, unit = isOverview() ? 'thread' : METRICS.sessions.label === 'Runs' ? 'run' : 'session'
    ;[['Busiest day', busiest ? shortDate(busiest) + ' · ' + time(byDay[busiest] * 60000) : '–'],
      ['Longest ' + unit, best ? time(best.agentMinutes * 60000) : '–'],
      ['Average per ' + unit, cur.length ? time(total(cur, METRICS.time.pick) / cur.length) : '–'],
      ['Average per priced ' + unit, averageCost === null ? '–' : money(averageCost)]].forEach(function (f) {
      var r = h('div', 'fact'); r.append(h('span', '', f[0]), h('span', 'num', f[1])); facts.append(r)
    })
  }

  // The share card: the numbers and the stream of what is on screen.
  function card() {
    var list = scope(), n = span(), keys = days(n), cur = inDays(list, keys).filter(function (t) { return !state.hidden[t.project] })
    var projects = names.filter(function (p) { return cur.some(function (t) { return t.project === p }) })
    var label = state.node.kind === 'project' ? state.node.label : isOverview() ? plural(projects.length, 'project') : byId('crumb').textContent
    byId('c-scope').textContent = label + ' · ' + (state.period ? 'last ' + n + ' days' : 'all time')
    ;['time', 'cost', 'tokens', 'sessions'].forEach(function (key) {
      var m = METRICS[key], value = metricTotal(cur, m)
      byId('c-' + key).textContent = value === null ? 'Unknown' : m.fmt(value)
    })
    byId('c-sessions').previousElementSibling.textContent = METRICS.sessions.label
    var g = byId('c-stream'), W = 1200, base = 600, topY = 380; g.textContent = ''
    var layers = projects.map(function (p) { return perDay(cur.filter(function (t) { return t.project === p }), keys, METRICS.time.pick) })
    var totals = keys.map(function (_, i) { return layers.reduce(function (a, r) { return a + r[i] }, 0) }), max = Math.max.apply(null, totals.concat([0]))
    if (max <= 0) return
    var x = function (i) { return n > 1 ? i * W / (n - 1) : W / 2 }, y = function (v) { return base - v / max * (base - topY) }, acc = keys.map(function () { return 0 }), shapes = []
    layers.forEach(function (r, li) {
      var lower = acc, upper = acc.map(function (a, i) { return a + r[i] }); acc = upper
      var up = smooth(upper.map(function (v, i) { return [x(i), y(v)] })), low = smooth(lower.map(function (v, i) { return [x(i), y(v)] }).reverse())
      shapes.push({ d: up + 'L' + low.slice(1) + 'Z', fill: 'url(#cf' + PALETTE.indexOf(colorOf(projects[li])) + ')', top: up })
    })
    svg('path', { d: shapes[shapes.length - 1].top + 'L' + W + ',' + base + 'L0,' + base + 'Z', fill: '#5fe08a', opacity: .18, filter: 'url(#cglow)' }, g)
    shapes.forEach(function (s) { svg('path', { d: s.d, fill: s.fill }, g) })
  }

  function openPath(item) {
    function find(n) {
      if (n === item) return true
      if (!n.children.some(find)) return false
      opened.add(n); return true
    }
    tree.projects.concat(tree.more).some(find)
  }
  function render() {
    names = Array.from(new Set(inDays(scope(), days(span())).map(function (t) { return t.project })))
    sidebar(); header(); kpis(); chart(); table(); heat(); card()
  }

  function download(blob, name) { var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click() }
  // The saved card carries its own copy of the logo, so it stands alone.
  function cardText() { var c = byId('card').cloneNode(true); c.querySelector('defs').append(byId('pt-logo').cloneNode(true)); return new XMLSerializer().serializeToString(c) }
  function saveSvg() { download(new Blob([cardText()], { type: 'image/svg+xml' }), 'ponytail-card.svg') }
  function savePng() {
    var img = new Image()
    img.onload = function () {
      try { var c = document.createElement('canvas'); c.width = 1200; c.height = 630; c.getContext('2d').drawImage(img, 0, 0); c.toBlob(function (b) { b ? download(b, 'ponytail-card.png') : saveSvg() }) } catch (e) { saveSvg() }
    }
    img.onerror = saveSvg
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(cardText())
  }

  byId('q').addEventListener('input', function (e) { state.q = e.target.value; table() })
  document.querySelectorAll('[data-metric]').forEach(function (b) {
    b.addEventListener('click', function () { state.metric = b.getAttribute('data-metric'); document.querySelectorAll('[data-metric]').forEach(function (x) { x.classList.toggle('on', x === b) }); chart() })
  })
  document.querySelectorAll('[data-period]').forEach(function (b) {
    b.addEventListener('click', function () { state.period = +b.getAttribute('data-period'); document.querySelectorAll('[data-period]').forEach(function (x) { x.classList.toggle('on', x === b) }); render() })
  })
  var resizing; window.addEventListener('resize', function () { clearTimeout(resizing); resizing = setTimeout(chart, 120) })
  byId('share').addEventListener('click', function () { byId('share-dialog').showModal() })
  byId('share-close').addEventListener('click', function () { byId('share-dialog').close() })
  byId('save-png').addEventListener('click', savePng)
  byId('save-svg').addEventListener('click', saveSvg)
  var THEMES = ['dark', 'light', 'system']
  function applyTheme(choice) {
    document.documentElement.setAttribute('data-theme', choice)
    var b = byId('theme'), next = THEMES[(THEMES.indexOf(choice) + 1) % THEMES.length]
    b.setAttribute('data-choice', choice)
    b.setAttribute('aria-label', 'Theme: ' + choice + ', switch to ' + next)
    b.title = 'Theme: ' + choice
  }
  var saved = 'dark'
  try { saved = localStorage.getItem('ponytail-board-theme') || 'dark' } catch (e) {}
  applyTheme(THEMES.indexOf(saved) >= 0 ? saved : 'dark')
  byId('theme').addEventListener('click', function () {
    var next = THEMES[(THEMES.indexOf(byId('theme').getAttribute('data-choice')) + 1) % THEMES.length]
    applyTheme(next)
    try { localStorage.setItem('ponytail-board-theme', next) } catch (e) {}
  })

  var tree = navigation()
  state.node = tree.home
  var colors = Array.from(new Set(tree.projects.map(function (n) { return n.label }).concat(D.tasks.map(function (t) { return t.project }))))
  var recent = new Set(inDays(tree.home.rows, days(state.period)))
  var initial = tree.home.rows.find(function (t) { return recent.has(t) && t.node.kind === 'child' })
    || tree.home.rows.find(function (t) { return recent.has(t) && t.node.children.length })
    || tree.home.rows.find(function (t) { return recent.has(t) })
  if (initial) openPath(initial.node.kind === 'child' ? initial.node : initial.node.children[0] || initial.node)
  render()
})()`

// The share card stays dark in both themes: an image for X or LinkedIn, not part of the page's look.
// The page fills its numbers and stream; the logo symbol joins it when the card is saved.
const SANS = "Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
const MONO = "'JetBrains Mono', ui-monospace, Menlo, monospace"
const cardStat = (y: number, label: string, id: string) =>
  `<text x="760" y="${y}" font-size="20" fill="#8d8b84">${label}</text><text id="${id}" x="1128" y="${y}" text-anchor="end" font-family="${MONO}" font-size="30" fill="#f3f2ee"></text>`
const CARD = `<svg id="card" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630" font-family="${SANS}">
<defs>${PALETTE.map((c, i) => `<linearGradient id="cf${i}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".95"/><stop offset="1" stop-color="${c}" stop-opacity=".55"/></linearGradient>`).join('')}<filter id="cglow" x="-20%" y="-50%" width="140%" height="200%"><feGaussianBlur stdDeviation="12"/></filter><radialGradient id="chalo" cx=".62" cy=".8" r=".6"><stop offset="0" stop-color="#5fe08a" stop-opacity=".16"/><stop offset="1" stop-color="#5fe08a" stop-opacity="0"/></radialGradient></defs>
<rect width="1200" height="630" fill="#070707"/><rect width="1200" height="630" fill="url(#chalo)"/>
<g id="c-stream"></g><rect y="600" width="1200" height="30" fill="#070707"/>
<use href="#pt-logo" x="72" y="62" width="48" height="55"/>
<text x="134" y="98" font-family="${MONO}" font-size="28" font-weight="600" fill="#f3f2ee">ponytail</text>
<text id="c-scope" x="1128" y="98" text-anchor="end" font-size="20" fill="#8d8b84"></text>
<text x="72" y="196" font-size="22" fill="#8d8b84">Agent time</text><text id="c-time" x="66" y="292" font-family="${MONO}" font-size="104" font-weight="600" letter-spacing="-5" fill="#f3f2ee"></text>
${cardStat(172, 'Known cost', 'c-cost')}${cardStat(228, 'Tokens', 'c-tokens')}${cardStat(284, 'Sessions', 'c-sessions')}
<text x="72" y="621" font-family="${MONO}" font-size="15" fill="#5e5c55">measured in Claude Code</text><text x="1128" y="621" text-anchor="end" font-family="${MONO}" font-size="15" fill="#5fe08a">ponytail.dev</text></svg>`

// JSON inside a script block: "<" is escaped so no name can close the block.
const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

// Dark, light, system: CSS shows the icon of the current choice.
const THEME_BUTTON = '<button type="button" class="theme" id="theme" data-choice="dark" aria-label="Theme: dark" title="Theme: dark"><svg class="i-system" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg><svg class="i-light" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg><svg class="i-dark" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg></button>'

// The tab icon: the same face, centred on a square canvas.
const FAVICON = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="-78 0 1241 1241"><g fill="#1d1c1a">${LOGO_PATHS}</g></svg>`)}`

const SEARCH_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>'

export function boardHtml(tasks: Task[], now: number, metadata = ''): string {
  const seg = (attr: string, items: [string, string][], on: string) =>
    items.map(([value, label]) => `<button type="button" data-${attr}="${value}"${value === on ? ' class="on"' : ''}>${label}</button>`).join('')
  return `<!doctype html><html lang="en" data-theme="dark"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ponytail board</title><link rel="icon" href="${FAVICON}"><style>${CSS}</style></head>
<body><svg class="sprite" aria-hidden="true" focusable="false"><symbol id="pt-logo" viewBox="${LOGO_VIEWBOX}"><g fill="#1d1c1a">${LOGO_PATHS}</g></symbol></svg>
<div class="app">
<aside class="side"><div class="brand"><span class="logo"><svg viewBox="${LOGO_VIEWBOX}" aria-hidden="true"><use href="#pt-logo"/></svg></span>ponytail</div><div class="side-label">Projects</div><nav id="projects" aria-label="Projects and chats"></nav><div class="side-foot"><div class="foot-text">Local board<br>${esc(day(now))}</div><span class="foot-sep"></span>${THEME_BUTTON}</div></aside>
<main>
<div class="top"><div><div class="crumb">Board / <b id="crumb"></b></div><h1 tabindex="-1" id="title"></h1><p id="subtitle"></p></div>
<div class="actions"><div class="seg" role="group" aria-label="Period">${seg('period', [['7', '7d'], ['30', '30d'], ['90', '90d'], ['0', 'All']], '7')}</div><button type="button" class="btn" id="share">Share card</button></div></div>
<section class="kpis" id="kpis"></section>
<section class="card chart-card"><div class="chart-head"><div><div class="label" id="chart-sub"></div><div class="big num" id="chart-total"></div></div>
<div class="seg" role="group" aria-label="Metric">${seg('metric', [['time', 'Agent time'], ['cost', 'Cost'], ['tokens', 'Tokens']], 'time')}</div></div>
<div class="chart-wrap"><svg id="stream" role="img" aria-label="Per project and day"></svg><div class="tip" id="tip" hidden></div></div><div class="legend" id="legend"></div></section>
<div class="grid2">
<section class="card list"><div class="list-head"><h3><span id="list-title">Threads</span><span class="n" id="count"></span></h3><label class="search">${SEARCH_ICON}<input id="q" type="search" placeholder="Search activity" aria-label="Search activity"></label></div>
<div class="table-wrap"><table><thead><tr><th id="item">Thread</th><th class="r">Agent time</th><th class="r">Cost</th><th class="r">Tokens</th><th class="r">Turns</th><th>Tests</th></tr></thead><tbody id="rows"></tbody></table></div></section>
<section class="card heat"><h3>Activity</h3><div class="sub">Agent time per day, last 12 weeks</div><svg id="heat" role="img" aria-label="Agent time per day, last 12 weeks"></svg>
<div class="heroes"><div><div class="hero-label"><i style="color:#5fe08a">✦</i>Active days</div><div class="hero-value num" id="h-active"></div><div class="hero-sub" id="h-active-sub"></div></div>
<div><div class="hero-label"><i style="color:#ffd166">◆</i>Streak</div><div class="hero-value num" id="h-streak"></div><div class="hero-sub" id="h-streak-sub"></div></div></div><div id="facts"></div></section>
</div>
<footer>Measured by ponytail's band in Claude Code. Cost is the API-priced cost Claude Code reports (/cost), not a bill. Subagent usage is included in the thread. Separate subagent prices are unavailable.</footer>
</main></div>
<dialog id="share-dialog"><div class="dlg-head"><b>Share card</b><div class="dlg-actions"><button type="button" class="btn" id="save-png">Save PNG</button><button type="button" class="btn" id="save-svg">Save SVG</button><button type="button" class="btn" id="share-close">Close</button></div></div><div class="dlg-body">${CARD}</div></dialog>
<script type="application/json" id="board-data">${json({ now, tasks: threads(tasks, metadata) })}</script>
<script>${APP}</script></body></html>`
}
