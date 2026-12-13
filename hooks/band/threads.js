// Local board metadata. A transcript filename identifies the chat, even across worktrees.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { startsTurn, human, fromSdk, readRecords, workerStats } = require('../ponytail-band-import');
const { ledgerRows, rowKey, updateLedger } = require('./ledger');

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

function applyDesktop(info, chat) {
  if (!chat) return;
  if (chat.from) {
    info.kind = 'child';
    if (chat.parent) info.parent = chat.parent;
  } else if (!info.kind) info.kind = 'chat';
  if (typeof chat.title === 'string' && chat.title.trim()) info.title = chat.title.trim().slice(0, 120);
  if (typeof chat.cwd === 'string' && chat.cwd) {
    const root = chat.cwd.split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0];
    info.project = /[\\/]Claude[\\/]scratch-workspaces[\\/]/.test(root) ? 'No project' : path.basename(root);
  }
}

function activity(dir, id, live) {
  const info = origin(path.join(dir, id + '.jsonl'), id);
  const run = /(?:^|-)(?:ponytail-bench|benchmarks-agentic-runs)-(\d{8}-\d{6})-(?:from-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})-)?/i.exec(path.basename(dir));
  if (info.kind !== 'chat' && run && /--.+--.+--\d+$/.test(path.basename(dir))) {
    info.batch = run[1];
    if (run[2]) info.parent = run[2];
  }
  const session = path.join(dir, id), sub = path.join(session, 'subagents');
  if (!fs.lstatSync(session, { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(sub, { throwIfNoEntry: false })?.isDirectory()) return info;
  const agents = new Map();
  for (const file of entries(sub)) {
    const match = /^agent-([\w-]+)\.(meta\.json|jsonl)$/.exec(file.name);
    if (!match || !file.isFile()) continue;
    const agent = match[1];
    if (!agents.has(agent)) agents.set(agent, { id: agent });
    if (match[2] === 'jsonl') {
      if (!live || live.agentId === agent) {
        try {
          const records = readRecords(path.join(sub, file.name)).filter(r => r.isSidechain && (!r.agentId || r.agentId === agent));
          Object.assign(agents.get(agent), workerStats(records));
        } catch { /* A partial worker log still has a name and a parent. */ }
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
  if (agents.size) info.agents = [...agents.values()];
  return info;
}

function merge(a, b) {
  if (!Array.isArray(a?.agents) || !b.agents) return { ...a, ...b };
  const agents = new Map(a.agents.filter(worker => worker?.id).map(worker => [worker.id, worker]));
  for (const worker of b.agents) agents.set(worker.id, { ...agents.get(worker.id), ...worker });
  return { ...a, ...b, agents: [...agents.values()] };
}

// Scan history only when opening the board or building the first index.
function indexThreads(dir, projects, live, desktop = desktopRoot(projects)) {
  const file = path.join(dir, 'board-threads.json');
  const found = new Map();
  function visit(folder, id, turn) {
    if (!/^[\w-]+$/.test(id)) return;
    found.set(id, merge(found.get(id), activity(folder, id, turn)));
  }
  const full = !live || !fs.existsSync(file);
  const wanted = new Set();
  if (full) {
    for (const entry of entries(dir)) {
      if (!entry.isFile() || !entry.name.endsWith('.csv')) continue;
      for (const row of ledgerRows(fs.readFileSync(path.join(dir, entry.name), 'utf8'))) {
        const key = rowKey(row);
        wanted.add(key.slice(0, key.lastIndexOf('-')));
      }
    }
    for (const project of entries(projects)) {
      if (!project.isDirectory()) continue;
      const folder = path.join(projects, project.name);
      for (const log of entries(folder)) {
        if (!log.isFile() || !log.name.endsWith('.jsonl')) continue;
        const id = log.name.slice(0, -6);
        if (wanted.has(id) || wanted.has(id.slice(0, 8))) visit(folder, id);
      }
    }
  }
  if (live) {
    const id = live.key.replace(/-\d+$/, '');
    wanted.add(id);
    if (live.transcript && path.basename(live.transcript) === id + '.jsonl') visit(path.dirname(live.transcript), id, live);
    if (live.interactive && !found.get(id)?.kind) found.set(id, { ...found.get(id), kind: 'chat' });
    if (live.workers?.length) found.set(id, merge({ agents: live.workers }, found.get(id) || {}));
  }
  if (full || (live && !live.agentId)) {
    const chats = desktopChats(desktop);
    for (const [id, chat] of chats) {
      if (!wanted.has(id) && !wanted.has(id.slice(0, 8))) continue;
      const info = found.get(id) || {};
      applyDesktop(info, chat);
      found.set(id, info);
    }
  }
  if (!found.size && fs.existsSync(file)) return;
  updateLedger(file, text => {
    const index = Object.create(null);
    try { if (text) Object.assign(index, JSON.parse(text)); } catch { /* Rebuild a damaged cache. */ }
    for (const [id, info] of found) index[id] = merge(index[id], info);
    const updated = JSON.stringify(index);
    return updated === text ? null : updated;
  }, 0o600);
}

module.exports = { indexThreads };
