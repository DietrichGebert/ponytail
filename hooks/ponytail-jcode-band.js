#!/usr/bin/env node
// ponytail — the band for jcode. jcode runs this as its `[display] status_command`, draws the rows
// it prints above the prompt and writes clicks back on stdin. Claude Code's band is a plugin module
// jcode cannot load, so the numbers come from the session files jcode saves after every message.
// Needs Node 22.18 or later: the band's shared helpers are TypeScript.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { registerHooks } = require('node:module');
const { atomicWrite, upsertLedger } = require('./band/ledger');
const { ledgerDir, projectOf, replyCost } = require('./ponytail-band-import');

const LEVELS = ['off', 'lite', 'full', 'ultra'];
const ACTIVATED = '<system-reminder>\n# Active Skill\n\n# Skill: ponytail\n';
const POLL_MS = 1000;

// Claude Code's loader resolves the band's './board' imports, Node wants the extension.
async function loadBand() {
  registerHooks({
    resolve: (name, context, next) => next(/^\.\/(board|logo)$/.test(name) ? name + '.ts' : name, context),
  });
  return { ...await import('./band/metrics.ts'), ...await import('./band/board.ts') };
}

// Folds a session's messages into the band's counters. A message counts once, however often it is read.
function counter(band, session, project) {
  const seen = new Set();
  const testRuns = new Set();
  let turnStart = 0, turnMs = 0, doneMs = 0, activated = false;
  const b = {
    level: 'off', model: '', cost: 0, spent: 0, turns: 0, turnCosts: [], tokens: band.NO_TOKENS, busyMs: 0,
    name: '', project, session, reused: [], created: [], openCallers: [], tests: { state: 'none' },
    priced: true, idle: true,
  };

  function prompt(text, at) {
    doneMs += turnMs;
    turnMs = 0;
    turnStart = at;
    b.turns++;
    b.turnCosts.push(0);
    b.idle = false;
    b.name ||= text.split('\n')[0].slice(0, 60);
    // jcode strips `/ponytail` and sends the rest, so a level arrives as a prompt of its own.
    const word = text.toLowerCase();
    if (word === 'stop ponytail' || word === 'normal mode') b.level = 'off';
    else if (activated && LEVELS.includes(word)) b.level = word;
  }
  function activate() {
    activated = true;
    if (b.level === 'off') b.level = 'full';
  }

  function toolUse({ id, name, input = {} }) {
    if (name === 'bash' && band.isTestCommand(input.command ?? '')) testRuns.add(id);
    const files = name === 'edit' || name === 'write' ? [input.file_path ?? '']
      : name === 'apply_patch' ? [...(input.patch_text ?? '').matchAll(/^(?:\*\*\* \w+ File: |\+\+\+ (?:b\/)?)(.+)$/gm)].map(m => m[1]) : [];
    if (b.tests.state !== 'none' && files.some(band.isCode)) b.tests = { state: 'stale' };
    if (name === 'skill_manage' && input.action === 'load' && input.name === 'ponytail') activate();
  }

  function toolResult({ tool_use_id: id, content, is_error: failed }) {
    if (!testRuns.delete(id)) return;
    const text = typeof content === 'string' ? content : JSON.stringify(content ?? '');
    // A run that outlasts jcode's foreground limit reports its result elsewhere.
    if (/^Tool 'bash' was moved to background/.test(text)) return;
    b.tests = { state: failed || /\nExit code: [1-9]\d*\s*$/.test(text) ? 'fail' : 'pass', ...band.testCounts(text) };
  }

  function add(message, model) {
    if (seen.has(message.id)) return;
    seen.add(message.id);
    const at = Date.parse(message.timestamp) || 0;
    const blocks = Array.isArray(message.content) ? message.content : [];
    const text = blocks.filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
    if (message.role === 'user') {
      const results = blocks.filter(c => c.type === 'tool_result');
      results.forEach(toolResult);
      if (message.display_role) {
        if (text.startsWith(ACTIVATED)) activate();
      } else if (text.startsWith('[User interrupted')) b.idle = true;
      else if (!results.length && text) prompt(text, at);
      return;
    }
    if (message.role !== 'assistant') return;
    if (turnStart && at > turnStart) turnMs = at - turnStart;
    b.busyMs = doneMs + turnMs;
    b.idle = !blocks.some(c => c.type === 'tool_use');
    blocks.filter(c => c.type === 'tool_use').forEach(toolUse);
    const used = message.token_usage;
    if (!used) return;
    b.model = model || b.model;
    const read = used.cache_read_input_tokens || 0, write = used.cache_creation_input_tokens || 0;
    // OpenAI-style input already includes cached tokens, prompt_tokens counts them once for everyone.
    const input = Math.max(0, (used.prompt_tokens ?? used.input_tokens + read + write) - read - write);
    const usage = {
      input_tokens: input, output_tokens: used.output_tokens || 0,
      cache_read_input_tokens: read, cache_creation_input_tokens: write,
    };
    b.tokens = band.addTokens(b.tokens, usage);
    // shortcut: every cache write is priced at the 5-minute rate, use the split once jcode saves it.
    const price = replyCost(b.model, usage);
    if (price === null) b.priced = false;
    b.spent += price ?? 0;
    if (b.turnCosts.length) b.turnCosts[b.turnCosts.length - 1] += price ?? 0;
  }
  return { b, add };
}

// jcode appends messages to <id>.journal.jsonl and now and then folds them into <id>.json.
function reader(dir, id, add) {
  const saved = path.join(dir, `${id}.json`), journal = path.join(dir, `${id}.journal.jsonl`);
  let savedStamp = '', offset = 0, inode, model = '', started = 0;
  const stat = file => fs.statSync(file, { throwIfNoEntry: false });

  function readSaved() {
    const s = stat(saved);
    const stamp = s ? `${s.ino}:${s.size}:${s.mtimeMs}` : '';
    if (!s || stamp === savedStamp) return;
    const session = JSON.parse(fs.readFileSync(saved, 'utf8'));
    savedStamp = stamp;
    model = session.model || model;
    started = Date.parse(session.created_at) || started;
    // shortcut: folded messages lose their own model, so one switched mid-session is priced as the last.
    for (const message of session.messages ?? []) add(message, model);
  }

  function readJournal() {
    const s = stat(journal);
    if (!s) return;
    if (s.ino !== inode || s.size < offset) offset = 0;
    inode = s.ino;
    if (s.size === offset) return;
    const fd = fs.openSync(journal, 'r');
    let chunk;
    try {
      chunk = Buffer.alloc(s.size - offset);
      chunk = chunk.subarray(0, fs.readSync(fd, chunk, 0, chunk.length, offset));
    } finally {
      fs.closeSync(fd);
    }
    const end = chunk.lastIndexOf(10) + 1; // A line still being written waits for the next poll.
    offset += end;
    for (const line of chunk.toString('utf8', 0, end).split('\n')) {
      if (!line) continue;
      const entry = JSON.parse(line);
      model = entry.meta?.model || model;
      for (const message of entry.append_messages ?? []) add(message, model);
    }
  }
  return () => {
    readSaved(); // Holds the older messages.
    readJournal();
    return started;
  };
}

function rows(band, b, details, markdown) {
  const cost = b.priced ? `$${b.spent.toFixed(2)}` : `${band.fmtTokens(band.totalTokens(b.tokens))} tokens`;
  const last = b.turnCosts.at(-1);
  const tests = { pass: ['success', '✓ '], fail: ['error', '✗ '], stale: ['dim', 'tests '] }[b.tests.state];
  const testItem = tests ? [{ text: tests[1] + band.testsLabel(b.tests), tone: tests[0] }] : [];
  // A bare skill command only loads the skill in jcode, the words after it start the turn.
  const buttons = [
    { text: 'Review', submit: '/ponytail-review review the current changes' },
    { text: 'Audit', submit: '/ponytail-audit audit this repository' },
    { text: 'Board', click: 'board' },
    { text: details ? 'Compact' : 'Details', click: 'details' },
  ];
  if (!details) {
    return [[
      { text: `● ${b.level}`, tone: b.level === 'off' ? 'dim' : 'accent', click: 'details' },
      { text: cost },
      ...(b.priced && last !== undefined ? [{ text: `last $${last.toFixed(2)}`, tone: 'dim' }] : []),
      { text: band.elapsed(b.busyMs), tone: 'dim' },
      ...testItem,
      { fill: true },
      ...buttons,
    ]];
  }
  const each = n => (b.turns ? n / b.turns : 0);
  return [
    [
      ...LEVELS.map(level => ({ text: level, tone: level === b.level ? 'accent' : 'dim', submit: `/ponytail ${level}` })),
      { fill: true },
      { text: 'Copy', copy: markdown },
      ...buttons,
    ],
    [
      ...(b.priced ? [{ text: `cost ${cost}` }, { text: `last $${(last ?? 0).toFixed(2)} · ⌀ $${each(b.spent).toFixed(2)}`, tone: 'dim' }] : []),
      { text: `tokens ${band.fmtTokens(band.totalTokens(b.tokens))}` },
      { text: `${band.fmtTokens(b.tokens.output)} output · ${b.turns} ${b.turns === 1 ? 'turn' : 'turns'}`, tone: 'dim' },
      { text: `agent time ${band.elapsed(b.busyMs)}` },
      { text: `⌀ ${band.elapsed(each(b.busyMs))} / turn`, tone: 'dim' },
      ...testItem,
    ],
  ];
}

function writeBoard(band, dir) {
  const names = fs.readdirSync(dir).filter(name => name.endsWith('.csv')).sort();
  const tasks = names.flatMap(name => band.tasksFrom(fs.readFileSync(path.join(dir, name), 'utf8')));
  let threads = '';
  try { threads = fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'); } catch { /* No Claude Code sessions yet. */ }
  const file = path.join(dir, 'board.html');
  atomicWrite(file, band.boardHtml(tasks, Date.now(), threads));
  return file;
}

function openFile(file) {
  const [command, ...args] = process.platform === 'win32' ? ['cmd', '/c', 'start', '', file]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', file];
  spawn(command, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

async function main() {
  const session = process.env.JCODE_STATUS_SESSION_ID;
  if (!session) throw new Error('JCODE_STATUS_SESSION_ID is not set: jcode starts this as its [display] status_command');
  const band = await loadBand();
  const project = projectOf(process.cwd(), new Map());
  const { b, add } = counter(band, session, project);
  const read = reader(path.join(process.env.JCODE_HOME || path.join(os.homedir(), '.jcode'), 'sessions'), session, add);
  const dir = ledgerDir();
  let details = false, printed = '', recorded = '', error = '';

  function record(snapshot) {
    const row = band.csvRow(snapshot, b.priced ? undefined : { cost_usd: '' });
    if (!b.idle || !b.turns || row === recorded) return;
    upsertLedger(path.join(dir, `${project.replace(/[^\w.-]/g, '_')}.csv`), band.CSV_HEADER, snapshot.key, row);
    recorded = row;
  }
  function tick() {
    try {
      const snapshot = band.snapshot(b, read());
      const line = JSON.stringify({ rows: rows(band, b, details, band.markdown(snapshot)) });
      if (line !== printed) process.stdout.write(line + '\n');
      printed = line;
      record(snapshot);
      error = '';
    } catch (e) {
      // The next poll retries. Say each problem once.
      if (e.message !== error) process.stderr.write(`ponytail band: ${e.message}\n`);
      error = e.message;
    }
  }
  function click(id) {
    if (id === 'details') details = !details;
    if (id === 'board') {
      fs.mkdirSync(dir, { recursive: true });
      openFile(writeBoard(band, dir));
    }
    tick();
  }

  tick();
  setInterval(tick, POLL_MS);
  const input = require('node:readline').createInterface({ input: process.stdin });
  input.on('line', line => {
    try { click(JSON.parse(line).click); } catch (e) { process.stderr.write(`ponytail band: ${e.message}\n`); }
  });
  input.on('close', () => process.exit(0));
}

if (require.main === module) {
  main().catch(e => {
    process.stderr.write(`ponytail band: ${e.message}\n`);
    process.exitCode = 1;
  });
}
