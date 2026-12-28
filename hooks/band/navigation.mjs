// Embedded in the standalone board. Only use arguments and built-ins here.
export function navigation(tasks) {
  function node(kind, label, rows) {
    return { kind: kind, label: label, rows: rows, children: [] }
  }

  // A worker is a breakdown of the parent row. Only independent sessions enter the totals.
  function addWorkers(host, t) {
    var workers = new Map()
    ;(t.agents || []).forEach(function (a) {
      var label = a.description || a.agentType || 'Subagent ' + a.id.slice(0, 8)
      var usage = a.started ? a : a.logUsage || a
      var row = { name: label, project: t.project, model: a.model || '', level: 'import', cost: null,
        started: usage.started, turns: usage.turns, tokens: usage.tokens, agentMinutes: usage.agentMinutes }
      var measured = typeof row.started === 'string' && [row.turns, row.agentMinutes].every(function (n) { return Number.isFinite(n) && n >= 0 })
        && (Number.isFinite(row.tokens) && row.tokens >= 0 || usage !== a && row.tokens === null)
      if (measured && row.started && row.started < earliest) earliest = row.started
      var worker = node('agent', label, measured ? [row] : [])
      worker.fromLog = measured && usage !== a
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

  var ordered = tasks.slice().sort(function (a, b) { return b.started.localeCompare(a.started) })
  var earliest = ordered.length ? ordered[ordered.length - 1].started : ''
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
  return { home: home, projects: Array.from(projects.values()), more: [benchmarks, automated, other, node('all', 'All activity', ordered)], earliest: earliest }
}
