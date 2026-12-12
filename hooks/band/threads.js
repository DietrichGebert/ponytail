// Local board metadata. A transcript filename identifies the chat, even across worktrees.
const fs = require('node:fs');
const path = require('node:path');
const { ledgerRows, rowKey, updateLedger } = require('./ledger');

function entries(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return []; }
}

function activity(dir, id) {
  const info = {};
  const run = /(?:^|-)(?:ponytail-bench|benchmarks-agentic-runs)-(\d{8}-\d{6})-(?:from-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})-)?/i.exec(path.basename(dir));
  if (run && /--.+--.+--\d+$/.test(path.basename(dir))) {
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
    if (match[2] !== 'meta.json') continue;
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

// Scan filenames only when opening the board or building the first index. A turn visits just its own folder.
function indexThreads(dir, projects, live) {
  const file = path.join(dir, 'board-threads.json');
  const found = new Map();
  function visit(folder, id) {
    if (!/^[\w-]+$/.test(id)) return;
    found.set(id, merge(found.get(id), activity(folder, id)));
  }
  if (!live || !fs.existsSync(file)) {
    const wanted = new Set();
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
    if (live.transcript && path.basename(live.transcript) === id + '.jsonl') visit(path.dirname(live.transcript), id);
    if (live.agentIds?.length) found.set(id, merge(found.get(id), { agents: live.agentIds.map(id => ({ id })) }));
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
