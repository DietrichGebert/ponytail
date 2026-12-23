// RFC 4180 rows: quoted fields may hold commas, doubled quotes and line breaks.
function parseCsv(text, raw) {
  // Windows editors can save a ledger with a UTF-8 BOM; keep it out of the first header name.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const rows = []
  let row = []
  let field = ''
  let start = 0
  function finish(end) {
    row.push(field)
    if (row.some(f => f !== '')) {
      rows.push(row)
      raw?.push(text.slice(start, end))
    }
    row = []
    field = ''
  }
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
      finish(i)
      if (c === '\r' && text[i + 1] === '\n') i++
      start = i + 1
    } else field += c
  }
  finish(text.length)
  return rows
}

function taskReader(head) {
  if (!head?.includes('key') || !head.includes('cost_usd')) return () => undefined
  const at = (row, col) => row[head.indexOf(col)] ?? ''
  const num = (row, col) => {
    const value = at(row, col).trim()
    return value ? Number(value) : NaN
  }
  return row => {
    // The importer leaves the cost cell empty when pricing is unavailable.
    const cost = row[head.indexOf('cost_usd')] === '' ? null : num(row, 'cost_usd')
    const turns = num(row, 'turns'), agentMinutes = num(row, 'agent_minutes'), tokens = num(row, 'tokens_total')
    const reuse = at(row, 'reuse_pct') === '' ? null : num(row, 'reuse_pct')
    const started = at(row, 'started')
    const date = started.slice(0, 10)
    const midnight = new Date(date + 'T00:00:00Z')
    if (!Number.isFinite(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== date) return
    if (!at(row, 'key').trim() || ![cost ?? 0, turns, agentMinutes, tokens, reuse ?? 0].every(n => Number.isFinite(n) && n >= 0)) return
    if (!Number.isSafeInteger(turns) || !Number.isSafeInteger(tokens) || (reuse !== null && reuse > 100)) return
    return { key: at(row, 'key'), started, project: at(row, 'project'), name: at(row, 'name'), cost, turns, agentMinutes, tokens, reuse,
      tests: at(row, 'tests'), level: at(row, 'level'), model: at(row, 'model') }
  }
}

// Resolve a legacy key only when its transcript and start time are unambiguous.
function snapshots(tasks, known) {
  const short = new Map()
  const session = key => key.replace(/-\d+$/, '')
  const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
  const keys = new Set(tasks.map(t => t.key))
  const sessions = new Set(tasks.map(t => session(t.key)))
  const starts = new Map()
  for (const key of keys) {
    const prefix = session(key)
    if (prefix.length === 8) starts.set(prefix, starts.has(prefix) ? '' : key)
  }
  for (const id of new Set([...known, ...sessions])) {
    if (!uuid.test(id)) continue
    const prefix = id.slice(0, 8)
    short.set(prefix, short.has(prefix) ? '' : id)
  }
  const groups = new Map()
  for (const task of tasks) {
    const key = session(task.key)
    let id = key
    if (key.length === 8) {
      const full = short.get(key)
      // Join only a verified transcript with a compatible start. Otherwise use the whole saved key.
      const uniqueStart = full && !sessions.has(full) && starts.get(key)
      id = full && known.has(full) && (uniqueStart || keys.has(full + task.key.slice(8))) ? full : task.key
    } else if (!uuid.test(key) && !known.has(key)) {
      id = undefined
    }
    const identity = id || task
    const group = groups.get(identity)
    if (group) group.rows.push(task)
    else groups.set(identity, { id: id === task.key && key.length === 8 ? undefined : id, rows: [task] })
  }
  for (const group of groups.values()) group.rows.sort((a, b) => b.turns - a.turns || b.tokens - a.tokens)
  return groups.values()
}

// A session key survives later turns, so check the counters too before showing its workers.
const workerTotals = task => [task.turns, task.tokens, task.agentMinutes].join('/')

export { parseCsv, taskReader, snapshots, workerTotals }
