// Local board metadata. A transcript filename identifies the chat, even across worktrees.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { startsTurn, human, fromSdk, projectOf, workerLogs, workerStats, workerReceipt, paidReplies, tokenCount, combinedMessages, collectToolWaits } = require('../ponytail-band-import');
const { updateLedger, importUsageRef } = require('./ledger');

function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
}

function desktopRoot(projects) {
  if (path.resolve(projects) !== path.join(os.homedir(), '.claude', 'projects')) return;
  const base = process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? process.env.APPDATA : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return base && path.join(base, 'Claude', 'claude-code-sessions');
}

// Desktop links side chats by its own session ID. The ledger uses the CLI ID.
function desktopChats(root) {
  const chats = new Map(), ids = new Map();
  if (!root || !fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return chats;
  const folders = dir => entries(dir).filter(e => e.isDirectory()).map(e => path.join(dir, e.name));
  for (const dir of folders(root).flatMap(folders)) {
    for (const file of entries(dir)) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      try {
        const name = path.join(dir, file.name);
        if (fs.statSync(name).size > 1024 * 1024) continue;
        const d = JSON.parse(fs.readFileSync(name, 'utf8'));
        // Older Claude Desktop sessions omitted recordKind.
        if (typeof d?.sessionId !== 'string' || !d.sessionId || file.name !== d.sessionId + '.json') continue;
        if (typeof d.cliSessionId !== 'string' || !d.cliSessionId) continue;
        if (d.recordKind !== undefined && d.recordKind !== 'ccd') continue;
        ids.set(d.sessionId, d.cliSessionId);
        chats.set(d.cliSessionId, { cwd: d.cwd, title: d.title, from: d.spawnedFrom?.sessionId });
      } catch { /* A desktop session may still be saving. */ }
    }
  }
  for (const chat of chats.values()) if (chat.from) chat.parent = ids.get(chat.from);
  return chats;
}

// Only the first real turn establishes who opened a session. An SDK can inherit the desktop entrypoint.
function origin(file, id) {
  const info = {};
  let fd;
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return info;
    fd = fs.openSync(file, 'r');
    // shortcut: leave long preambles unclassified until a live prompt or desktop record confirms the chat.
    const head = Buffer.allocUnsafe(256 * 1024);
    let offset = 0, start = 0;
    while (offset < head.length) {
      const n = fs.readSync(fd, head, offset, Math.min(16384, head.length - offset), offset);
      offset += n;
      const bytes = head.subarray(0, offset);
      for (;;) {
        let end = bytes.indexOf(10, start);
        if (end < 0 && (n || start >= offset)) break;
        if (end < 0) end = offset;
        const line = bytes.toString('utf8', start, end);
        start = end + 1;
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        if (!r || r.isSidechain || (r.sessionId && r.sessionId !== id)) continue;
        if (typeof r.parentSessionId === 'string' && r.parentSessionId !== id) info.parent = r.parentSessionId;
        if (!startsTurn(r)) continue;
        const time = Date.parse(r.timestamp);
        if (Number.isFinite(time)) {
          info.firstTurn = time;
          info.kind = undefined;
        }
        if (human(r)) info.kind = 'chat';
        else if (r.turnOrigin || r.origin?.kind || fromSdk(r)) info.kind = 'automated';
        return info;
      }
      if (!n) break;
    }
  } catch { /* Missing transcripts cannot prove a chat was interactive. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return info;
}

function applyDesktop(info, chat, roots) {
  if (!chat) return;
  if (chat.from) {
    info.kind = 'child';
    if (chat.parent) info.parent = chat.parent;
  } else if (!info.kind) info.kind = 'chat';
  if (typeof chat.title === 'string' && chat.title.trim()) info.title = chat.title.trim().slice(0, 120);
  if (typeof chat.cwd === 'string' && chat.cwd) {
    info.project = /[\\/]Claude[\\/]scratch-workspaces[\\/]/.test(chat.cwd) ? 'No project' : projectOf(chat.cwd, roots);
  }
}

function activity(dir, id, agents, logs, live) {
  const info = origin(path.join(dir, id + '.jsonl'), id);
  const run = /(?:^|-)(?:ponytail-bench|benchmarks-agentic-runs)-(\d{8}-\d{6})-(?:from-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})-)?/i.exec(path.basename(dir));
  if (info.kind !== 'chat' && run && /--.+--.+--\d+$/.test(path.basename(dir))) {
    info.batch = run[1];
    if (run[2]) info.parent = run[2];
  }
  const session = path.join(dir, id), sub = path.join(session, 'subagents');
  if (!fs.lstatSync(session, { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(sub, { throwIfNoEntry: false })?.isDirectory()) return info;
  for (const file of entries(sub)) {
    const match = /^agent-([\w-]+)\.(meta\.json|jsonl)$/.exec(file.name);
    if (!match || !file.isFile()) continue;
    const agent = match[1];
    if (!agents.has(agent)) agents.set(agent, { id: agent });
    if (match[2] === 'jsonl') {
      if (!live || live.agentId === agent) {
        if (!logs.has(agent)) logs.set(agent, []);
        logs.get(agent).push(path.join(sub, file.name));
      }
      continue;
    }
    try {
      const meta = path.join(sub, file.name);
      if (fs.statSync(meta).size > 65536) continue;
      const data = JSON.parse(fs.readFileSync(meta, 'utf8'));
      for (const key of ['agentType', 'description', 'model', 'parentAgentId']) {
        if (typeof data[key] === 'string') agents.get(agent)[key] = data[key].slice(0, 240);
      }
    } catch { /* Older or unfinished workers still appear by ID. */ }
  }
  return info;
}

function merge(a, b) {
  // Later transcript copies can start at a different turn, including on a live resume.
  const earlier = a?.firstTurn < (b.firstTurn ?? Infinity);
  const confirmed = !b.kind && a?.kind && (a.firstTurn === b.firstTurn || a.firstTurn === undefined);
  if (a?.kind === 'child' || (b.kind !== 'child' && (earlier || confirmed))) {
    b = { ...b, firstTurn: a.firstTurn ?? b.firstTurn, kind: a.kind };
  }
  if (!Array.isArray(a?.agents) || !b.agents) return { ...a, ...b };
  const agents = new Map(a.agents.filter(worker => worker?.id).map(worker => [worker.id, worker]));
  for (const worker of b.agents) agents.set(worker.id, { ...agents.get(worker.id), ...worker });
  return { ...a, ...b, agents: [...agents.values()] };
}

// Match the board's snapshot order, including file order for equal counters.
function savedRows(dir, known, { parseCsv, taskReader, snapshots, workerTotals }, tasks = []) {
  const rows = new Map();
  if (!fs.statSync(dir, { throwIfNoEntry: false })) return rows;
  const files = fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isFile() && e.name.endsWith('.csv')).map(e => e.name).sort();
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const raw = [];
    const [head, ...data] = parseCsv(text, raw);
    const read = taskReader(head);
    data.forEach((fields, i) => {
      const task = read(fields);
      if (task) tasks.push({ ...task, raw: raw[i + 1] });
    });
  }
  for (const { id, rows: [main] } of snapshots(tasks, known)) {
    main.totals = workerTotals(main);
    // An ambiguous prefix must stay visible to the board even though it cannot own usage.
    rows.set(id || main.key.replace(/-\d+$/, ''), main);
  }
  return rows;
}

const unknownUsage = { started: null, turns: null, tokens: null, agentMinutes: null };
const matchesLive = (entry, task) => entry?.liveKey === task.key && entry.savedTotals === task.totals;
const duration = w => Math.round((w?.agentMinutes || 0) * 60000);
const csvMinutes = ms => Number((ms / 60000).toFixed(1));

// A timestamp cannot tell us which turns or reply updates were already in the save.
function tiedTurns(timeline, at, task, alternatives) {
  const choices = new Map();
  for (const { agent, stats } of timeline) {
    if (stats.end > at) continue;
    if (stats.end < at) choices.set(agent, [{ stats }]);
    else {
      if (!choices.has(agent)) choices.set(agent, [{}]);
      choices.get(agent).push({ stats });
    }
  }
  for (const [agent, versions] of alternatives || []) {
    if (!choices.has(agent)) choices.set(agent, [{}]);
    choices.get(agent).push(...versions);
  }
  let states = [{ tokens: task.mainTokens, ms: task.mainMs }];
  for (const [agent, versions] of choices) {
    const next = new Map();
    for (const state of states) for (const { prefix, stats } of versions) {
      const tokens = state.tokens + (stats?.tokens || 0), ms = state.ms + duration(stats);
      if (tokens > task.tokens || csvMinutes(ms) > task.agentMinutes) continue;
      const key = tokens + '/' + ms;
      if (next.has(key)) continue;
      // shortcut: keep the chronological fallback above 4096 distinct sums, split large ties if real logs reach it.
      if (next.size >= 4096) return;
      next.set(key, { tokens, ms, agent, stats, prefix, previous: state });
    }
    if (!next.size) return;
    states = next.values();
  }
  for (let state of states) {
    if (state.tokens !== task.tokens || csvMinutes(state.ms) !== task.agentMinutes) continue;
    const saved = new Map(), prefixes = new Map();
    for (; state.previous; state = state.previous) {
      if (state.stats) saved.set(state.agent, state.stats);
      if (state.prefix) prefixes.set(state.agent, state.prefix);
    }
    return { saved, prefixes };
  }
}

// An older CSV only gives the total. Keep the finished turns up to that total.
function matchSavedTurns(timeline, task) {
  let saved = new Map(), tokens = task.mainTokens, ms = task.mainMs, tiedAt;
  timeline.sort((a, b) => a.stats.end - b.stats.end);
  for (const [i, { agent, stats }] of timeline.entries()) {
    const prior = saved.get(agent);
    const added = stats.tokens - (prior?.tokens || 0), elapsed = duration(stats) - duration(prior);
    if (tokens + added > task.tokens || csvMinutes(ms + elapsed) > task.agentMinutes) {
      if (timeline[i - 1]?.stats.end === stats.end || timeline[i + 1]?.stats.end === stats.end) tiedAt = stats.end;
      break;
    }
    tokens += added;
    ms += elapsed;
    saved.set(agent, stats);
  }
  if (tokens !== task.tokens || csvMinutes(ms) !== task.agentMinutes) {
    if (tiedAt === undefined) return;
    saved = tiedTurns(timeline, tiedAt, task)?.saved;
  }
  if (saved?.size) return saved;
}

// A log can contain the next turn. Prefer counters from completed live saves over estimates.
function liveWorkers(info, previous, task, live) {
  const { key } = task;
  const imported = importUsageRef(task.raw);
  if (info.agents || live?.workers) {
    info.savedKey = key;
    info.savedTotals = task.totals;
  }
  if (Array.isArray(live?.workers) && live.key === key) info.liveKey = key;
  if (!info.agents && !live?.workers?.length) return;
  const workers = new Map((info.agents || []).map(w => [w.id, w]));
  const completed = new Map();
  const legacy = !imported && live && !live.restore && !previous?.liveKey && previous?.savedKey === key;
  for (const w of previous?.agents || []) {
    if ((w.completed && previous.liveKey === key) || (legacy && w.started)) completed.set(w.id, w);
  }
  for (const w of live?.key === key ? live.workers || [] : []) {
    const known = completed.get(w.id);
    if (!w.started) {
      if (!workers.has(w.id)) workers.set(w.id, { id: w.id });
    } else if (!known || w.turns > known.turns || (w.turns === known.turns && w.tokens > known.tokens)) {
      completed.set(w.id, w);
    }
  }
  for (const w of completed.values()) {
    const measured = workers.get(w.id);
    // Recover only this worker's pre-resume history. A longer log can include another worker's replies.
    const old = imported && live?.agentId === w.id && previous?.agents?.find(a => a.id === w.id && a.started && !a.completed);
    const recover = old && measured?.turns === old.turns + w.turns && measured.tokens === old.tokens + w.tokens;
    const { started, turns, tokens, agentMinutes } = recover ? measured : w;
    workers.set(w.id, { ...measured, id: w.id, started, turns, tokens, agentMinutes, completed: true });
  }
  info.agents = [...workers.values()];
  fitWorkers(info.agents, task, imported, !imported && info.liveKey === key);
}

function fitWorkers(agents, task, imported, completedOnly) {
  let tokens = task.tokens - (task.mainTokens || 0);
  let usedMs = task.mainMs || 0;
  // If the history has gaps, prefer a match to both counters, then the earliest finish.
  const priority = w => w.completed ? 2 : Number(!imported && w.tokens === tokens && csvMinutes(usedMs + duration(w)) === task.agentMinutes);
  const order = agents.slice().sort((a, b) => priority(b) - priority(a) || (imported ? 0 : (a.end ?? Infinity) - (b.end ?? Infinity)));
  for (const w of order) {
    delete w.end;
    if (w.completed) delete w.logUsage;
    const workerMs = duration(w);
    if ((completedOnly && !w.completed) || w.tokens > tokens || csvMinutes(usedMs + workerMs) > task.agentMinutes) {
      Object.assign(w, unknownUsage, { completed: false });
      continue;
    }
    tokens -= w.tokens || 0;
    usedMs += workerMs;
    if (w.started) delete w.logUsage;
  }
}

// Hash a file's size and mtime, plus its bytes when touched near scanTime to avoid same-tick races.
function fileTag(filePath, stat, scanTime) {
  const tag = `${stat.size}:${stat.mtimeMs}`;
  if (stat.mtimeMs < scanTime - 2000) return tag;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const hash = createHash('sha256');
    if (stat.size <= 65536) {
      const buf = Buffer.allocUnsafe(stat.size);
      const n = stat.size ? fs.readSync(fd, buf, 0, stat.size, 0) : 0;
      hash.update(buf.subarray(0, n));
    } else {
      const buf = Buffer.allocUnsafe(2048);
      const head = fs.readSync(fd, buf, 0, 1024, 0);
      const tail = fs.readSync(fd, buf, 1024, 1024, stat.size - 1024);
      hash.update(buf.subarray(0, head)).update(buf.subarray(1024, 1024 + tail));
    }
    return `${tag}:${hash.digest('hex')}`;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function sessionFilesHash(id, sources, task, scanTime) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([task.key, task.totals, task.level, importUsageRef(task.raw)]));
  for (const folder of [...(sources || [])].sort()) {
    hash.update('\0folder:' + folder);
    const main = path.join(folder, id + '.jsonl');
    const mainStat = fs.lstatSync(main, { throwIfNoEntry: false });
    if (mainStat?.isFile()) {
      const tag = fileTag(main, mainStat, scanTime);
      if (!tag) return null;
      hash.update('\0main:' + tag);
    }
    const session = path.join(folder, id), sub = path.join(session, 'subagents');
    if (!fs.lstatSync(session, { throwIfNoEntry: false })?.isDirectory() ||
        !fs.lstatSync(sub, { throwIfNoEntry: false })?.isDirectory()) continue;
    const files = entries(sub)
      .filter(e => e.isFile() && /^agent-([\w-]+)\.(meta\.json|jsonl)$/.test(e.name))
      .map(e => e.name)
      .sort();
    for (const name of files) {
      const full = path.join(sub, name);
      const stat = fs.lstatSync(full, { throwIfNoEntry: false });
      if (!stat?.isFile()) continue;
      const tag = fileTag(full, stat, scanTime);
      if (!tag) return null;
      hash.update('\0' + name + ':' + tag);
    }
  }
  return hash.digest('hex');
}

function receiptsHash(dir, receipts, scanTime) {
  const hash = createHash('sha256');
  for (const id of receipts) {
    const file = path.join(dir, 'import-usage', id + '.json');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile()) {
      hash.update('\0' + id + ':missing');
      continue;
    }
    const tag = fileTag(file, stat, scanTime);
    if (!tag) return null;
    hash.update('\0' + id + ':' + tag);
  }
  return hash.digest('hex');
}

function matchesScanStamp(stamp, dir, id, sources, task) {
  if (typeof stamp !== 'string') return false;
  const parts = stamp.split(':');
  if (parts.length !== 3 && parts.length !== 4) return false;
  const scanTime = Number(parts[0]);
  if (!Number.isFinite(scanTime)) return false;
  if (sessionFilesHash(id, sources, task, scanTime) !== parts[1]) return false;
  const ref = importUsageRef(task.raw);
  const head = ref?.startsWith('v2.') ? [ref.slice(3)] : [];
  const extra = parts[3] ? parts[3].split(',') : [];
  if (!extra.every(id => /^[a-f0-9]{64}$/.test(id))) return false;
  return receiptsHash(dir, [...head, ...extra], scanTime) === parts[2];
}

// Scan history only when opening the board or building the first index.
async function indexThreads(dir, projects, live, desktop = desktopRoot(projects)) {
  const reader = await import('./rows.mjs');
  const file = path.join(dir, 'board-threads.json');
  const found = new Map(), folders = new Map();
  function visit(folder, id) {
    if (!/^[\w-]+$/.test(id)) return;
    if (!folders.has(id)) folders.set(id, new Set());
    folders.get(id).add(folder);
  }
  let cached;
  try { cached = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* Rebuild from ledgers. */ }
  const full = !live || !cached;
  const current = live?.key.replace(/-\d+$/, '');
  if (full || ((live.agentId || live.restore) && /^[\w-]+$/.test(current))) {
    const workers = [];
    for (const project of entries(projects)) {
      if (!project.isDirectory()) continue;
      const folder = path.join(projects, project.name);
      if (!full) {
        if (fs.lstatSync(path.join(folder, current + '.jsonl'), { throwIfNoEntry: false })?.isFile()) visit(folder, current);
        if (fs.lstatSync(path.join(folder, current), { throwIfNoEntry: false })?.isDirectory()) workers.push([folder, current]);
        continue;
      }
      for (const log of entries(folder)) {
        if (log.isFile() && log.name.endsWith('.jsonl')) visit(folder, log.name.slice(0, -6));
        else if (log.isDirectory()) workers.push([folder, log.name]);
      }
    }
    // A worker can live in another worktree. Without a main log we cannot exclude copied replies.
    for (const [folder, id] of workers) folders.get(id)?.add(folder);
  }
  const chats = full || !live?.agentId ? desktopChats(desktop) : new Map();
  const known = new Set([...Object.keys(cached || {}), ...folders.keys(), ...chats.keys()]);
  if (current) known.add(current);
  const tasks = [], wanted = savedRows(dir, known, reader, tasks);
  let paid;
  const paidTokens = id => (paid ??= paidReplies(dir, tasks)).get(id);
  const saved = wanted.get(current);
  if (live?.restore && saved?.key === live.key && !importUsageRef(saved.raw) && matchesLive(cached?.[current], saved)) return cached[current];
  if (live?.row && wanted.get(current)?.raw !== live.row) {
    if (!full) return;
    live = undefined;
  }
  if (live) {
    if (live.transcript && path.basename(live.transcript) === current + '.jsonl') visit(path.dirname(live.transcript), current);
    if (!folders.has(current)) folders.set(current, new Set());
  }
  if (live?.restore && saved?.key === live.key && cached?.[current]?.savedKey === live.key
      && cached[current].savedTotals === saved.totals
      && matchesScanStamp(cached[current].scanStamp, dir, current, folders.get(current), saved)) {
    return cached[current];
  }
  for (const [id, sources] of folders) {
    const task = wanted.get(id) || wanted.get(id.slice(0, 8));
    if (!task) continue;
    const agents = new Map(), logs = new Map();
    const turn = id === current ? live : undefined;
    let info = {};
    const { key, raw: row } = task;
    const currentLive = matchesLive(cached?.[id], task);
    const prior = currentLive || (turn?.workers && cached?.[id]?.liveKey === key) ? cached[id].agents : undefined;
    // Imported workers share one receipt. Recheck them together when it changes.
    const hasRef = !!importUsageRef(row);
    const scanAll = full || turn?.restore || (turn?.agentId && hasRef);
    for (const folder of sources) info = merge(info, activity(folder, id, agents, logs, scanAll ? undefined : turn));
    if (turn?.interactive && !info.kind) info.kind = 'chat';
    const completed = new Map((prior || []).filter(w => w.completed).map(w => [w.id, w]));
    for (const w of turn?.workers || []) if (w.started) completed.set(w.id, w);
    const liveSave = currentLive || Array.isArray(turn?.workers);
    // A restore can return one turn at a time. Recheck known historical logs on each full scan.
    const historical = scanAll && prior?.some(w => w.logUsage !== undefined && logs.has(w.id));
    const scanWorkers = logs.size && (!liveSave || hasRef || historical);
    const scanTime = scanAll && scanWorkers ? Date.now() : 0;
    const filesHash = scanTime ? sessionFilesHash(id, sources, task, scanTime) : null;
    const booked = scanWorkers && workerReceipt(task, dir, sources, id, liveSave, paidTokens);
    // Without a readable main log, only confirmed live counters can be trusted.
    if (scanWorkers && !booked) logs.clear();
    if (logs.size && liveSave) {
      // The receipt can predate a completed worker. Keep the snapshot until verified counters replace it.
      const previous = cached?.[id]?.savedKey === key && cached[id].agents;
      const byId = new Map((previous || []).map(w => [w.id, w]));
      for (const agent of logs.keys()) {
        const w = byId.get(agent);
        if (w?.logUsage) agents.get(agent).logUsage = w.logUsage;
        if (booked?.tokens || (historical && w?.logUsage !== undefined)) continue;
        if (booked?.logOnly && (w?.started || completed.has(agent))) continue;
        logs.delete(agent);
      }
    }
    if (booked) {
      task.mainTokens = booked.mainTokens;
      task.mainMs = booked.mainMs;
    }
    // Recorded parents own the shared prefix, even when their logs are longer than their children's.
    const parents = new Map((cached?.[id]?.agents || []).map(w => [w.id, w.parentAgentId]));
    for (const w of agents.values()) if (w.parentAgentId) parents.set(w.id, w.parentAgentId);
    const workers = workerLogs(logs, booked, parents);
    const present = new Map(workers.map(w => [w.agent, w]));
    // A file that failed to open must lose its cached counters just like a missing file.
    if (scanAll && liveSave) for (const w of agents.values()) if (!present.has(w.id)) delete w.logUsage;
    for (const w of workers) {
      for (const p of w.parents) {
        for (const ancestor of present.get(p)?.parents || []) w.parents.add(ancestor);
      }
      w.parents.delete(w.agent);
      if (w.whole) w.whole.parents = w.parents;
    }
    // Without a completed owner's log, another log may be a copy of the same replies.
    let missingOwner = [...completed.keys()].some(agent => !present.has(agent));
    function ordered(list, book) {
      if (!list.length) return list;
      const bySize = (a, b) => a.messages.size - b.messages.size || (a.whole || a).messages.size - (b.whole || b).messages.size;
      list.sort((a, b) => {
        const done = Number(completed.has(b.agent)) - Number(completed.has(a.agent));
        const left = a.whole || a, right = b.whole || b;
        return a.parents.size - b.parents.size || (!book.logOnly && done)
          || bySize(a, b)
          || b.turns.length - a.turns.length || right.turns.length - left.turns.length
          || done || a.agent.localeCompare(b.agent);
      });
      if (book.reuse) list = list.filter(log => !book.reuse.has(log));
      // Choose the most complete turn for each reply. A missing prompt affects only that turn.
      const version = book.original ? -1 : 1;
      // Only logs beside a main transcript could have supplied this reply to the importer.
      const bySource = (log, prior, id) => Number(!!log.local?.has(id)) - Number(!!prior.local?.has(id));
      const compare = (a, b, log, prior, prefer, id) => bySource(log, prior, id)
        || a.start - b.start
        || Number(log.agent === prefer) - Number(prior.agent === prefer)
        || version * (a.anchors.size - b.anchors.size)
        || bySize(prior, log) || version * (a.end - b.end || a.tokens - b.tokens);
      if (!book.timed && list.length > 1) book.best ??= combinedMessages(list);
      book.owners = new Map();
      for (const log of list) for (const turn of log.turns) for (const id of turn.anchors.keys()) {
        const old = book.owners.get(id);
        // A descendant can retain a closer prompt even when the parent owns the reply.
        if (old && turn.start > old.start) old.start = turn.start;
        if (old && (old.log.parents.size < log.parents.size || (!book.logOnly && completed.has(old.log.agent) && !completed.has(log.agent)))) continue;
        if (!old || compare(turn, old.turn, log, old.log, book.saved?.get(id) || book.prefer, id) > 0) {
          book.owners.set(id, { log, turn, start: turn.start, reserved: book.claimed.has(id) });
        }
      }
      // Borrow the child's prompt for replies and errors that survived in the parent log.
      for (const log of list) if (log.leading) {
        for (const id of log.leading.anchors.keys()) {
          const owner = book.owners.get(id);
          if (!owner) book.owners.set(id, { log, turn: log.leading, reserved: book.claimed.has(id) });
          else if ((owner.log.parents.has(log.agent) && log.parents.size < owner.log.parents.size) ||
              (log.parents.size === owner.log.parents.size && bySource(log, owner.log, id) > 0 && !completed.has(owner.log.agent))) {
            owner.log = log;
            owner.borrowed = true;
          }
        }
      }
      // A missing parent's reply still bounds its child's work without transferring the parent's usage.
      for (const [id, owner] of book.owners) {
        const parent = owner.turn.copied?.get(id);
        if (parent && owner.log.agent !== parent) owner.log = { agent: parent };
      }
      // Only a tool result after the last copied reply proves separate work.
      book.waits = new Map();
      for (const log of list) for (const turn of log.leading ? [log.leading, ...log.turns] : log.turns) {
        collectToolWaits(book.waits, turn);
        if (!turn.tools) continue;
        let sharedEnd = -Infinity;
        if (book.timed) for (const [id, at] of turn.anchors) {
          const owner = book.owners.get(id);
          if (owner.log !== log) sharedEnd = Math.max(sharedEnd, book.lastReply.get(id) ?? at);
        }
        for (const [id, from, to, toolAgent] of turn.tools) {
          const owner = book.owners.get(id);
          const agent = toolAgent || (to <= sharedEnd ? owner.log.agent : log.agent);
          if (book.timed) (owner.tools ??= []).push([from, to, agent]);
          else if (agent !== log.agent) {
            const tools = owner.copiedTools ??= new Map();
            if (!tools.has(agent)) tools.set(agent, []);
            tools.get(agent).push([id, from, to]);
          }
        }
      }
      if (book.best) for (const log of list) {
        // Make the whole copied prefix available before the owner checks for idle gaps.
        if (log.leading) book.traces.push(log.leading.trace);
        for (const turn of log.turns) {
          if ([...turn.anchors.keys()].some(id => book.owners.get(id).log !== log)) book.traces.push(turn.trace);
        }
        for (const [id, time, undated] of log.updates) {
          if (undated && !(book.best.get(id)?.lastMs >= time)) continue;
          const owner = book.owners.get(id);
          if (owner && (owner.borrowed || owner.log !== log)) (owner.checkpoints ??= []).push(time);
        }
      }
      return list;
    }
    let history = workers.some(w => w.whole) && { claimed: new Map(booked.claimed), traces: booked.traces.slice() };
    function showLog(agent, detail) {
      if (!detail) return;
      const { started, turns, tokens, agentMinutes } = detail;
      const entry = agents.get(agent);
      entry.logUsage = { started, turns, tokens, agentMinutes };
      entry.model ??= detail.model;
    }
    const main = booked?.timeline && (workers.length > 1 || workers[0]?.versions || workers[0]?.revisions)
      && booked.mainTokens <= task.tokens && csvMinutes(booked.mainMs) <= task.agentMinutes
      && { claimed: new Map(booked.claimed), traces: booked.traces.slice() };
    const unlisted = [];
    for (const worker of ordered(workers, booked)) {
      const saved = completed.get(worker.agent);
      const entry = agents.get(worker.agent);
      const historicalLog = booked.tokens && !saved && ((!liveSave && task.level === 'import') ||
        prior?.some(w => w.id === worker.agent && w.logUsage !== undefined));
      const stats = workerStats(worker, booked, historicalLog && !booked.timed);
      if (missingOwner && !saved) {
        // A missing owner prevents new attribution. Keep only a snapshot the remaining log still supports.
        const old = entry.logUsage;
        if (old && (!stats || Object.keys(old).some(key => old[key] !== stats[key]))) delete entry.logUsage;
        Object.assign(entry, unknownUsage);
        continue;
      }
      // A fresh check can show that the entire cached turn belongs to a different worker.
      delete entry.logUsage;
      if (saved && (!stats || stats.tokens < saved.tokens || stats.turns < saved.turns)) missingOwner = true;
      if (!history && (!booked.timed || stats?.tokens === null)) showLog(worker.agent, stats);
      if (!stats && historicalLog && booked.timed) unlisted.push(worker);
      if (stats || booked.tokens || booked.logOnly) {
        const measured = !booked.logOnly && stats?.tokens != null && (booked.tokens || stats.tokens || stats.agentMinutes);
        Object.assign(entry, measured ? stats : unknownUsage);
      }
    }
    // The importer only sees workers beside a main file. Other worktrees can hold additional logs.
    if (unlisted.length && !missingOwner) {
      const display = { ...booked, timed: false, logOnly: true, best: combinedMessages(workers) };
      for (const worker of unlisted) showLog(worker.agent, workerStats(worker, display, true));
    }
    const shared = new Set(), copies = new Map(), spans = new Map();
    let reuse, ceiling;
    function workerTokens(messages, source, group) {
      let total = 0;
      for (const [id, message] of messages) {
        if (main.claimed.has(id)) continue;
        // Only the amount above the best remaining copy can change the total.
        let other = 0;
        if (source && booked.best && booked.best.get(id) !== source.messages.get(id)) {
          for (const w of workers) {
            if (w === source) continue;
            const log = group.get(w.agent) || w;
            const copy = log.messages.get(id);
            if (copy) other = Math.max(other, tokenCount(copy.usage || {}));
          }
        }
        total += Math.max(0, tokenCount(message.usage || {}) - other);
      }
      return total;
    }
    // Copies can extend a reply's clock, but cannot earn the same interval twice.
    function fullSpan(w, { leading, turns } = w) {
      function include(id, from, to) {
        const range = spans.get(id);
        if (!range) spans.set(id, { from, to, sources: new Set([w.agent]) });
        else {
          range.from = Math.min(range.from, from);
          range.to = Math.max(range.to, to);
          range.sources.add(w.agent);
        }
      }
      let ms = 0;
      for (const turn of leading ? [leading, ...turns] : turns) {
        // A complete copy of the main turn neither adds time nor links two workers.
        if ([...turn.anchors.keys()].every(id => main.claimed.has(id)) &&
            turn.intervals.every(([id, from, to]) => main.claimed.get(id)?.some(([a, b]) => a <= from && b >= to))) continue;
        const start = turn.start ?? turn.intervals[0]?.[1];
        let end = Math.max(turn.end ?? -Infinity, turn.intervals.at(-1)?.[2] ?? -Infinity);
        for (const [id, from, to] of turn.intervals) include(id, from, to);
        for (const [id, at] of turn.anchors) {
          const message = w.messages.get(id);
          if (!message) {
            // Local errors have a clock but no token record.
            const owner = booked.owners.get(id)?.log;
            if (owner && owner !== w) shared.add(w.agent).add(owner.agent);
          } else {
            if (booked.best && booked.best.get(id) !== message) shared.add(w.agent);
            const last = (booked.best?.get(id) || message).lastMs;
            if (last > at) include(id, at, last);
            end = Math.max(end, last);
          }
        }
        ms += Number.isFinite(start) ? Math.max(0, end - start) : Infinity;
      }
      return ms;
    }
    function enoughTime(prefixes, samples) {
      let ms = task.mainMs;
      for (const [id, { from, to, sources }] of spans) {
        let last = samples?.get(id)?.lastMs ?? -Infinity;
        // A shared reply keeps running until the last remaining copy ends.
        for (const agent of sources) last = Math.max(last, prefixes?.get(agent)?.until ?? Infinity);
        ms += Math.max(0, Math.min(to, last) - from);
      }
      return csvMinutes(ms) >= task.agentMinutes;
    }
    function canReachTotal() {
      ceiling = task.mainTokens + workerTokens(booked.best || workers[0].messages);
      if (ceiling < task.tokens) return false;
      let ms = task.mainMs;
      for (const w of workers) {
        if (booked.best) for (const [id, m] of w.messages) {
          if (booked.best.get(id) === m || main.claimed.has(id)) continue;
          shared.add(w.agent);
          if (!copies.has(id)) copies.set(id, []);
          copies.get(id).push(m);
        }
        let span = fullSpan(w);
        for (const v of w.versions || []) span = Math.max(span, fullSpan(w, v));
        ms += span;
      }
      if (csvMinutes(ms) < task.agentMinutes || !enoughTime()) return false;
      // Copies without a prompt can still extend a reply.
      for (const w of workers) for (const id of w.messages.keys()) spans.get(id)?.sources.add(w.agent);
      // Independent workers keep their counters while another log is shortened.
      reuse = new WeakMap(workers.filter(w => !shared.has(w.agent)).map(w => [w, []]));
      const byAgent = new Map(workers.map(w => [w.agent, reuse.get(w)]));
      for (const step of booked.timeline) byAgent.get(step.agent)?.push(step);
      return true;
    }
    let match;
    function matches(timeline) {
      const saved = matchSavedTurns(timeline, task);
      if (!saved) return false;
      // Another reply or tool result can keep an earlier turn open past this save.
      let until = -Infinity;
      for (const stats of saved.values()) until = Math.max(until, stats.end);
      const claimed = new Map(), timed = new Map();
      for (const { agent, stats, claims } of timeline) {
        const selected = saved.get(agent);
        if (!selected || stats.turns > selected.turns) continue;
        for (const [id, ranges, message] of claims) {
          if (message) claimed.set(id, message);
          if (ranges.length) timed.set(id, (timed.get(id) || []).concat(ranges));
        }
      }
      if (!match || claimed.size > match.count) match = { saved, timeline, count: claimed.size };
      // An old copy can claim the right reply ID and still miss an update before the save.
      for (const w of workers) for (const { id, at, order, tokens } of w.changes || []) {
        const selected = claimed.get(id);
        // A save without an undated first reply is a fallback if the totals also fit with it.
        if (order >= until && (Number.isFinite(at) || selected)) continue;
        if (!selected || at > selected.lastMs || tokens > tokenCount(selected.usage || {})) return false;
      }
      // A tool result can finish paid work without changing a reply's timestamp or tokens.
      const covers = (map, id, at) => map.get(id)?.some(([from, to]) => from < at && at <= to);
      if (main) for (const w of workers) for (const turn of w.turns) for (const [id, , at] of turn.intervals) {
        if (at < until && covers(booked.claimed, id, at) && !covers(main.claimed, id, at) && !covers(timed, id, at)) return false;
      }
      match = { saved, timeline };
      return true;
    }
    // Test the cumulative counters of each competing log, including earlier worktree copies.
    if (booked?.timeline && !matches(booked.timeline) && main && canReachTotal()) {
      const worktrees = new Map(), earliest = new Map(), candidates = [];
      for (const w of workers) {
        if (w.versions) for (const v of w.versions) {
          const log = { ...v, parents: w.parents, whole: w.whole || w };
          if (!worktrees.has(v.folder)) worktrees.set(v.folder, new Map());
          worktrees.get(v.folder).set(w.agent, log);
          // A shared final turn can hide an update to an earlier one.
          const prior = earliest.get(w.agent);
          log.end = v.turns.at(-1)?.end;
          log.tokens = log.elapsed = 0;
          for (const turn of v.turns) {
            log.tokens += turn.tokens;
            for (const [, from, to] of turn.intervals) log.elapsed += to - from;
          }
          const order = prior && (log.end - prior.end || log.tokens - prior.tokens || log.elapsed - prior.elapsed);
          if (Number.isFinite(log.end) && (!prior || order < 0)) earliest.set(w.agent, log);
          candidates.push(new Map([[w.agent, log]]));
        } else if (booked.best && [...w.messages].some(([id, m]) => !main.claimed.has(id) && booked.best.get(id) !== m)) {
          candidates.push(new Map([[w.agent, w]]));
        }
      }
      // Check workers from the same snapshot together before mixing copies.
      const groups = [...worktrees.values(), earliest].filter(group => group.size > 1);
      const previous = new Map();
      const newestFirst = (a, b) => b.lastMs - a.lastMs || tokenCount(b.usage || {}) - tokenCount(a.usage || {});
      function measure(group, { combine, samples = previous, saved } = {}) {
        const prefer = !saved && group.size === 1 ? group.keys().next().value : undefined;
        const sample = combine ? undefined : samples.size ? samples : group.get(prefer)?.messages;
        const original = { original: !combine, prefer, sample, saved, reuse, claimed: new Map(main.claimed),
          traces: main.traces.slice(), timeline: [], best: combine ? undefined : booked.best };
        const versions = workers.map(w => group.get(w.agent) || w);
        const current = new Map();
        for (const w of ordered(versions, original)) {
          const start = original.timeline.length;
          workerStats(w, original);
          const cache = shared.has(w.agent) ? current : reuse;
          cache.set(w, original.timeline.slice(start));
        }
        return versions.flatMap(w => reuse.get(w) || current.get(w));
      }
      // Shortening a log can change its order. Keep the same owner across all tied choices.
      const saved = new Map();
      for (const id of copies.keys()) saved.set(id, booked.owners.get(id)?.log.agent);
      function simultaneous(tied, options, at) {
        const alternatives = new Map();
        for (const [agent, prefixes] of options) {
          alternatives.set(agent, prefixes.map(prefix => {
            const steps = reuse.get(prefix) || measure(new Map(tied).set(agent, prefix), { saved });
            const stats = steps.findLast(s => s.agent === agent && s.stats.end <= at)?.stats;
            return { prefix, stats };
          }));
        }
        const match = tiedTurns(measure(tied, { saved }), at, task, alternatives);
        if (match) return new Map([...tied, ...match.prefixes]);
      }
      function* snapshots() {
        yield* groups;
        if (shared.size) yield new Map();
        yield* candidates;
        // After the combined count exceeds the save, only ties at that instant can still fit.
        const events = workers.flatMap(w => w.changes || []);
        const seen = new Map();
        let cutoff = Infinity, total = task.mainTokens;
        for (const { id, order, tokens } of events.sort((a, b) => a.order - b.order)) {
          const prior = seen.get(id) || 0;
          if (tokens <= prior) continue;
          total += tokens - prior;
          if (total > task.tokens) { cutoff = order; break; }
          seen.set(id, tokens);
        }
        // Reserve the smallest possible contribution when the other logs cannot cover the save.
        const counts = new Map(), required = new Map();
        const budget = task.tokens - task.mainTokens;
        let remaining = budget;
        // A shared reply contributes once, whichever copy supplies the saved count.
        for (const w of workers) {
          if (!reuse.has(w)) {
            for (const { id, tokens } of w.changes || []) {
              if (!counts.has(id)) counts.set(id, new Set());
              counts.get(id).add(tokens);
            }
            continue;
          }
          const possible = new Set([workerTokens(w.messages)]);
          for (const { stats } of reuse.get(w)) possible.add(stats.tokens);
          for (const r of w.revisions || []) possible.add(r.tokens);
          counts.set(w, possible);
        }
        for (const [key, possible] of counts) {
          let full = 0;
          for (const n of possible) full = Math.max(full, n);
          const need = task.tokens - (ceiling - full);
          if (need > 0) {
            let min = full;
            for (const n of possible) {
              if (n < need) possible.delete(n);
              else min = Math.min(min, n);
            }
            required.set(key, min);
            remaining -= min;
          } else possible.add(0);
        }
        // A prefix must leave a total the other independent workers can actually supply.
        function otherTotals(worker) {
          let sums;
          for (const [w, values] of counts) {
            if (w === worker || worker.messages.has(w)) continue;
            if (!sums) { sums = values; continue; }
            // shortcut: use the lower bound above 4096 combinations, split large sets if needed.
            if (sums.size * values.size > 4096) return;
            const next = new Set();
            for (const s of sums) for (const n of values) if (s + n <= budget) next.add(s + n);
            sums = next;
          }
          return sums || new Set([0]);
        }
        // Walk updates backwards. Keep one prefix per worker and stop at the first exact match.
        const changes = workers.flatMap(w => {
          if (!w.revisions) return [];
          const other = otherTotals(w);
          let limit = remaining + (required.get(w) || 0);
          let covered = 0;
          if (!reuse.has(w)) {
            // Once this prefix covers every copy, the other logs can only add unrelated replies.
            const missing = new Map();
            for (const [id, message] of w.messages) {
              limit += required.get(id) || 0;
              for (const copy of copies.get(id) || []) {
                if (copy !== message) missing.set(id, Math.max(missing.get(id) || 0, tokenCount(copy.usage || {})));
              }
            }
            for (const { id, tokens, total } of w.changes || []) {
              if (!missing.size) break;
              covered = total;
              if (tokens >= missing.get(id)) missing.delete(id);
            }
            if (missing.size) covered = Infinity;
          }
          const updates = w.revisions.filter(r => r.until <= cutoff && r.tokens <= limit &&
            (r.tokens < covered || !other || other.has(budget - r.tokens)));
          return updates.map(r => ({ ...r, w })).reverse();
        });
        // A shared reply can change between files without either file containing two versions.
        for (const [id, messages] of copies) {
          messages.sort(newestFirst);
          for (let i = 1; i < messages.length; i++) {
            const newer = messages[i - 1], older = messages[i];
            if (newestFirst(newer, older)) changes.push({ at: newer.lastMs, id, older });
          }
        }
        // An undated update can fall on either side of another worker's save.
        if (workers.length > 1 && changes.some(r => r.order > r.at)) {
          yield* rewind(changes.map(r => r.order > r.at ? { ...r, at: r.order } : r), ceiling);
          previous.clear();
        }
        yield* rewind(changes, ceiling);
      }
      function* rewind(changes, ceiling) {
        const earlier = new Map();
        changes.sort((a, b) => b.at - a.at || Number(!!b.older) - Number(!!a.older));
        const undated = changes.filter(r => r.order > r.at);
        const version = ({ read, w, until }) => ({ ...read(main), until, parents: w.parents, whole: w.whole || w });
        let tied, before, options;
        for (const [i, event] of changes.entries()) {
          const { w, at, id, older } = event;
          const sameTime = i > 0 && at === changes[i - 1].at;
          if (!sameTime) {
            if (ceiling < task.tokens || !enoughTime(earlier, previous)) break;
            // Overlapping gaps allow a save on either side of each worker's undated update.
            const overlap = undated.filter(r => r.at < at && at <= r.order);
            tied = overlap.length || at === changes[i + 1]?.at ? new Map(earlier) : null;
            options = tied && new Map();
            for (const r of overlap) {
              const { agent } = r.w;
              if (!options.has(agent)) options.set(agent, []);
              options.get(agent).push(r.prefix ??= version(r));
            }
            before = ceiling;
          }
          if (older) {
            previous.set(id, older);
            yield earlier;
            continue;
          }
          const prefix = event.prefix || version(event);
          const change = group => workerTokens(prefix.messages, w, group)
            - workerTokens((group.get(w.agent) || w).messages, w, group);
          if (tied && before + change(tied) >= task.tokens) {
            if (!options.has(w.agent)) options.set(w.agent, []);
            options.get(w.agent).push(prefix);
            if (sameTime) yield new Map(tied).set(w.agent, prefix);
          }
          ceiling += change(earlier);
          earlier.set(w.agent, prefix);
          if (ceiling >= task.tokens) yield earlier;
          if (options?.size && (options.size >= 2 || undated.length) && at !== changes[i + 1]?.at) {
            const match = simultaneous(tied, options, at);
            if (match) yield match;
          }
        }
      }
      for (const group of snapshots()) {
        if (matches(measure(group))) break;
        // A shorter log can predate the oldest copy retained by another worker.
        let earlier;
        if (previous.size) for (const log of group.values()) for (const [id, message] of log.messages) {
          const copy = (earlier || previous).get(id);
          if (copy && newestFirst(copy, message) < 0) (earlier ??= new Map(previous)).set(id, message);
        }
        if (earlier && matches(measure(group, { samples: earlier }))) break;
        // A child can hold the only surviving update of its parent's saved reply.
        if (shared.size && group.size && matches(measure(group, { combine: true }))) break;
      }
    }
    if (match) {
      for (const w of agents.values()) Object.assign(w, match.saved.get(w.id) || unknownUsage);
      if (match.timeline !== booked.timeline) {
        booked.timeline = match.timeline;
        // A matching save can predate other workers. Show their full logs after reserving that save.
        history = main;
        for (const entry of agents.values()) delete entry.logUsage;
      }
    }
    if (history) {
      // Reserve saved turns first, then assign later replies before children can claim copies.
      fitWorkers([...agents.values()], task, false, false);
      history.saved = new Map();
      for (const { agent, stats, claims, trace } of booked.timeline) {
        const saved = agents.get(agent);
        if (!saved.started || stats.turns > saved.turns) continue;
        for (const [id, ranges] of claims) {
          history.saved.set(id, agent);
          history.claimed.set(id, (history.claimed.get(id) || []).concat(ranges));
        }
        if (trace) history.traces.push(trace);
      }
      for (const log of ordered(workers.map(w => w.whole || w), history)) {
        const stats = workerStats(log, history);
        if (!agents.get(log.agent).started) showLog(log.agent, stats);
      }
    }
    if (agents.size) info.agents = [...agents.values()];
    if (filesHash && booked && !booked.unreadable) {
      const ref = importUsageRef(row);
      const receipts = booked.receipts ?? (ref?.startsWith('v2.') ? [ref.slice(3)] : []);
      const receiptHash = receiptsHash(dir, receipts, scanTime);
      if (receiptHash) {
        const extra = receipts.slice(1);
        info.scanStamp = extra.length ? `${scanTime}:${filesHash}:${receiptHash}:${extra.join(',')}` : `${scanTime}:${filesHash}:${receiptHash}`;
      }
    }
    found.set(id, info);
  }
  if (full || (live && !live.agentId)) {
    const roots = new Map();
    for (const [id, chat] of chats) {
      if (!full && id !== current) continue;
      if (!wanted.has(id) && !wanted.has(id.slice(0, 8))) continue;
      const info = found.get(id) || {};
      applyDesktop(info, chat, roots);
      found.set(id, info);
    }
  }
  let restored;
  updateLedger(file, text => {
    const index = Object.create(null);
    try { if (text) Object.assign(index, JSON.parse(text)); } catch { /* Rebuild a damaged cache. */ }
    // A save may have landed during the transcript scan. Recheck under the writer lock.
    const currentRows = savedRows(dir, new Set([...known, ...Object.keys(index)]), reader);
    for (const id of full ? new Set([...Object.keys(index), ...found.keys()]) : found.keys()) {
      const row = currentRows.get(id) || currentRows.get(id.slice(0, 8));
      if (!row) delete index[id];
      if (!row || row.raw !== (wanted.get(id) || wanted.get(id.slice(0, 8)))?.raw) found.delete(id);
      else if (!found.has(id)) found.set(id, {});
    }
    for (const [id, info] of found) {
      const task = wanted.get(id) || wanted.get(id.slice(0, 8));
      const previous = index[id];
      const saving = id === current && live?.workers;
      const rescan = full || live?.restore || (live?.agentId && importUsageRef(task.raw));
      if (rescan || previous?.savedKey !== task.key || (!saving && previous?.savedTotals !== task.totals)) {
        // Null remembers a missing historical log without keeping its numbers or admitting new live workers.
        const sameSave = previous?.savedKey === task.key && (saving || previous.savedTotals === task.totals);
        for (const w of previous?.agents || []) {
          if (sameSave && !w.completed && (w.started || w.logUsage !== undefined)) w.logUsage = null;
          else delete w.logUsage;
        }
      }
      // Older writers can change the totals under the same key without updating this index.
      const stale = previous?.liveKey && !saving && !matchesLive(previous, task);
      if (stale || (previous?.savedKey && previous.savedKey !== task.key)) {
        delete previous.liveKey;
        for (const w of previous.agents || []) Object.assign(w, unknownUsage, { completed: false });
      }
      // Reassign all estimates together. Only completed hook counters survive a missing log.
      if (previous?.agents && rescan) {
        for (const w of previous.agents) {
          if (!w.completed && w.started && !(live?.row && id === current && !previous.liveKey)) Object.assign(w, unknownUsage);
        }
      }
      const merged = merge(previous, info);
      if (!info.scanStamp) delete merged.scanStamp;
      liveWorkers(merged, previous, task, id === current ? live : undefined);
      index[id] = merged;
    }
    if (live?.restore && index[current]?.savedKey === live.key) restored = index[current];
    const updated = JSON.stringify(index);
    return updated === text ? null : updated;
  }, 0o600);
  return restored;
}

module.exports = { indexThreads };
