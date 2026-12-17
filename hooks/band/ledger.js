#!/usr/bin/env node
// Live turns and imports share a writer lock. The public claims also coordinate
// with ponytail-codex-band and ponytail-agy-band, which may evict paused writers.

const fs = require('fs');
const path = require('path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const LOCK = '.agy-band.lock';
const STALE_MS = 15 * 1000;
const TIMEOUT_MS = STALE_MS + 5 * 1000;
let sequence = 0;

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A retired claim is immediately stale to both external adapters, even if its PID is alive.
const RETIRED = 315532800; // 1980-01-01, representable on FAT.

function ownerGone(pid, issued, starts) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return true;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return e.code === 'ESRCH';
  }
  if (Date.now() - issued < STALE_MS) return false;
  // Compare wall-clock process start times with a margin for whole-second clocks.
  if (!starts.has(pid)) {
    let start;
    try {
      const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500 };
      if (process.platform === 'win32') {
        start = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
          `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString("o")`], options).trim();
      } else {
        start = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
          ...options, env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' },
        }).trim() + ' GMT';
      }
    } catch { /* A restricted process table may only expose the current boot. */ }
    starts.set(pid, Date.parse(start) || Date.now() - os.uptime() * 1000);
  }
  return issued + 2000 < starts.get(pid);
}

function waitFor(lock, deadline) {
  if (Date.now() >= deadline) throw new Error(`timed out waiting for ${lock}`);
  sleep(10);
}

function readLock(lock) {
  try {
    return fs.readFileSync(lock, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// Only local writers reuse retired inodes. Peers always unlink and create a new one.
// Publish a nonempty directory so a delayed cleanup can only remove its own marker.
function withLocalWriter(dir, deadline, starts, fn) {
  const lock = path.join(dir, '.ponytail-writer');
  const stage = fs.mkdtempSync(`${lock}.${process.pid}_${Date.now()}_`);
  const owner = path.basename(stage).slice('.ponytail-writer.'.length);
  let held = false;
  try {
    fs.writeFileSync(path.join(stage, owner), '', { flag: 'wx' });
    for (;;) {
      try {
        fs.renameSync(stage, lock);
        held = true;
        break;
      } catch (e) {
        if (!['EEXIST', 'ENOTEMPTY', 'EACCES', 'EPERM'].includes(e.code)) throw e;
        try {
          const [name] = fs.readdirSync(lock);
          const parts = name && /^(\d+)_(\d+)_\w+$/.exec(name);
          if (!name) fs.rmdirSync(lock);
          if (parts && ownerGone(Number(parts[1]), Number(parts[2]), starts)) {
            fs.unlinkSync(path.join(lock, name));
            fs.rmdirSync(lock);
          }
        } catch (err) {
          if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
        }
      }
      waitFor(lock, deadline);
    }
    return fn();
  } finally {
    if (held) {
      fs.unlinkSync(path.join(lock, owner));
      // A successor can atomically replace our empty directory before rmdir.
      try { fs.rmdirSync(lock); } catch (e) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e;
      }
    } else {
      fs.rmSync(stage, { recursive: true, force: true });
    }
  }
}

function withSharedLock(lock, deadline, starts, fn) {
  const token = `${process.pid}:${Date.now()}:${++sequence}\n`;
  for (;;) {
    let fd;
    let owned = false;
    try {
      try {
        fd = fs.openSync(lock, 'wx+', 0o600);
        owned = true;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try { fd = fs.openSync(lock, 'r+'); } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }
      if (fd !== undefined && !owned) {
        const stat = fs.fstatSync(fd);
        const contents = fs.readFileSync(fd, 'utf8');
        const age = Date.now() - stat.mtimeMs;
        if (contents === '' && !lock.endsWith('.reap') && age > STALE_MS) {
          // A legacy creator can still fill this inode. Leave it untouched. Its first
          // act after publishing a token is to sweep our temp before reading the CSV.
          return fn(() => {
            const current = fs.statSync(lock, { throwIfNoEntry: false });
            return current?.dev === stat.dev && current.ino === stat.ino && readLock(lock) === '';
          });
        }
        const match = /^(\d+):(\d+):(\d+)\n?$/.exec(contents);
        owned = stat.mtimeMs === RETIRED * 1000 || (match
          ? ownerGone(Number(match[1]), Number(match[2]), starts)
          : age > STALE_MS);
      }
      if (owned) {
        // Read and replace through one descriptor. A peer can replace the pathname at any time.
        const claim = () => {
          fs.writeSync(fd, token, 0, 'utf8');
          fs.ftruncateSync(fd, Buffer.byteLength(token));
          return readLock(lock) === token;
        };
        const claimed = lock.endsWith('.reap') ? claim()
          : withSharedLock(lock + '.reap', deadline, starts, claim);
        if (claimed) return fn(() => readLock(lock) === token);
      }
    } finally {
      if (fd !== undefined) {
        try {
          if (owned) fs.futimesSync(fd, RETIRED, RETIRED);
        } finally { fs.closeSync(fd); }
      }
    }
    waitFor(lock, deadline);
  }
}

// Windows refuses to replace a file another process has open, and peer sessions
// read every ledger CSV to build their board, so a brief hold is common. Retry
// the sharing errors for up to 2 s; check() throws if the writer lock was lost.
function renameWithRetry(temp, target, check) {
  const giveUp = Date.now() + 2000;
  for (;;) {
    try {
      fs.renameSync(temp, target);
      return;
    } catch (e) {
      if (e.code === 'ENOENT') {
        if (check) check();
        throw e;
      }
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || Date.now() >= giveUp) throw e;
      sleep(20);
      if (check) check();
    }
  }
}

function atomicWrite(file, text, publish = (temp, target) => renameWithRetry(temp, target), createMode = 0o666) {
  const temp = `${file}.tmp.${process.pid}.${Date.now()}.${++sequence}`;
  const prior = fs.statSync(file, { throwIfNoEntry: false });
  const mode = prior ? prior.mode & 0o777 : createMode;
  const fd = fs.openSync(temp, 'wx', mode);
  try {
    if (prior) fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, text, 'utf8');
    publish(temp, file, fd);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  } finally {
    fs.closeSync(fd);
  }
}

// A peer can die after evicting an expired writer but before sweeping its temp.
// Cancel such a writer before reading its last committed CSV, as both adapters do.
function discardStaleWrites(file, starts) {
  const dir = path.dirname(file);
  const prefix = path.basename(file) + '.tmp.';
  for (const name of fs.readdirSync(dir)) {
    const stage = /^\.ponytail-writer\.((\d+)_(\d+)_\w+)$/.exec(name);
    if (stage && ownerGone(Number(stage[2]), Number(stage[3]), starts)) {
      const dirPath = path.join(dir, name);
      fs.rmSync(path.join(dirPath, stage[1]), { force: true });
      try { fs.rmdirSync(dirPath); } catch (e) {
        // A waiter may have timed out, cleaned its stage and exited since readdir.
        if (e.code !== 'ENOENT') throw e;
      }
    }
    if (!name.startsWith(prefix) || !/^\d+\.\d+\.\d+$/.test(name.slice(prefix.length))) continue;
    const temp = path.join(dir, name);
    const stat = fs.statSync(temp, { throwIfNoEntry: false });
    if (stat?.isFile() && Date.now() - stat.mtimeMs > STALE_MS) fs.rmSync(temp, { force: true });
  }
}

function withLedgerWriter(dir, operation) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, LOCK);
  const displaced = new Error(`lost ledger lock: ${lock}`);
  const starts = new Map();
  const write = () => withSharedLock(lock, Date.now() + TIMEOUT_MS, starts, stillCurrent => operation((file, update, createMode) => {
    discardStaleWrites(file, starts);
    let existing = '';
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const result = update(existing);
    if (result === null) return;
    atomicWrite(file, result, (temp, target, fd) => {
      // Both adapters sweep before reading. A takeover either sees our published row
      // or removes this temp, even if the peer already decided to remove our guard.
      fs.futimesSync(fd, RETIRED, RETIRED);
      if (!stillCurrent()) throw displaced;
      renameWithRetry(temp, target, () => {
        if (!stillCurrent()) throw displaced;
      });
      const now = new Date();
      fs.futimesSync(fd, now, now);
    }, createMode);
  }));
  return withLocalWriter(dir, Date.now() + TIMEOUT_MS, starts, () => {
    try {
      return write();
    } catch (e) {
      if (e !== displaced) throw e;
      return write(); // Merge once more from the CSV actually published by the peer.
    }
  });
}

function updateLedger(file, update, createMode) {
  return withLedgerWriter(path.dirname(file), edit => edit(file, update, createMode));
}

// Keep each raw record intact. Quoted task names can span physical lines.
function ledgerRows(csv) {
  const rows = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i <= csv.length; i++) {
    const c = csv[i];
    if (c === '"') quoted = !quoted;
    if (i !== csv.length && (quoted || c !== '\n')) continue;
    // Old writers left bare CRs in titles. Only CRLF is a record terminator.
    const end = c === '\n' && csv[i - 1] === '\r' ? i - 1 : i;
    const row = csv.slice(start, end);
    if (row && !row.startsWith('key,')) rows.push(row);
    start = i + 1;
  }
  return rows;
}

function rowKey(row) {
  if (row.startsWith('"')) return /^"((?:[^"]|"")*)"/.exec(row)?.[1].replace(/""/g, '"') ?? '';
  return row.split(',', 1)[0];
}

function matchingRow(rows, key, legacyKey) {
  return rows.find(r => rowKey(r) === key)
    ?? (legacyKey !== key ? rows.find(r => rowKey(r) === legacyKey) : undefined);
}

// The optional last column identifies the usage included when this task was imported.
function importUsageRef(row) {
  return row && /^(?:(?:"(?:[^"]|"")*"|[^",]*),){16}(v2\.[a-f0-9]{64}|v1\.[A-Za-z0-9_-]+)$/.exec(row)?.[1];
}

function upsertLedger(file, header, key, row, legacyKey = key, restoredKey, refreshUsage) {
  let prepared, expected, updated;
  for (;;) {
    let capture;
    updateLedger(file, existing => {
      const rows = ledgerRows(existing);
      const match = matchingRow(rows, key, legacyKey);
      const storedKey = match ? rowKey(match) : null;
      if (restoredKey !== undefined && (restoredKey !== storedKey || (match && storedKey !== key))) {
        throw new Error('the task row changed before it could be restored');
      }
      const ref = header.endsWith(',import_usage') && row.endsWith(',') && importUsageRef(match);
      if (ref && refreshUsage && expected !== match) {
        capture = match;
        return null;
      }
      updated = ref ? row + (refreshUsage ? prepared : ref) : row;
      return [header, ...rows.filter(r => rowKey(r) !== key), updated].join('\n') + '\n';
    });
    if (!capture) return updated;
    // Read the transcript outside the shared lock. Recheck the exact task row before publishing.
    expected = capture;
    prepared = refreshUsage(capture) || importUsageRef(capture);
  }
}

function csvField(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const headerOf = csv => csv.split('\n', 1)[0].replace(/\r$/, '');
const fullKeyRow = (row, key) => row.replace(/^(?:"(?:[^"]|"")*"|[^,]*)/, () => csvField(key));

// Claim a legacy row under the writer lock before exposing its counters to a full session ID.
function readTask({ file, key, legacyKey, claimLegacy }) {
  let selected = '';
  function select(csv) {
    const rows = ledgerRows(csv);
    const match = matchingRow(rows, key, legacyKey);
    selected = '';
    if (!match) return null;
    const header = csv.split('\n', 1)[0].replace(/\r$/, '');
    const migrate = claimLegacy && rowKey(match) !== key;
    const row = migrate ? fullKeyRow(match, key) : match;
    selected = header + '\n' + row;
    if (!migrate) return null;
    rows[rows.indexOf(match)] = row;
    return [header, ...rows, ''].join('\n');
  }
  if (claimLegacy) updateLedger(file, select);
  else select(fs.readFileSync(file, 'utf8'));
  return selected;
}

// The project and key are the only fields a move changes. Keep quoted titles, legacy columns and import receipts intact.
function movedRow(row, key, project) {
  return fullKeyRow(row, key).replace(/^((?:"(?:[^"]|"")*"|[^,]*),(?:"(?:[^"]|"")*"|[^,]*),)(?:"(?:[^"]|"")*"|[^,]*)/,
    (_, prefix) => prefix + csvField(project));
}

function adoptTask({ file, key, legacyKey, project }) {
  let changed = false;
  const dir = path.dirname(file);
  return withLedgerWriter(dir, edit => {
    const matches = [];
    // The destination may have different casing on disk.
    const dest = fs.statSync(file, { throwIfNoEntry: false });
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.csv')) continue;
      const from = path.join(dir, entry.name);
      if (from === file) continue;
      const stat = fs.statSync(from, { throwIfNoEntry: false });
      if (!stat || (dest && stat.dev === dest.dev && stat.ino === dest.ino)) continue;
      const csv = fs.readFileSync(from, 'utf8');
      if (![key, legacyKey].some(k => csv.includes(k.replace(/"/g, '""')))) continue;
      const row = matchingRow(ledgerRows(csv), key, legacyKey);
      if (row) matches.push({ from, row, header: headerOf(csv), mode: stat.mode });
    }
    let selected = '', sources = [];
    edit(file, csv => {
      const rows = ledgerRows(csv);
      const local = matchingRow(rows, key, legacyKey);
      const full = (local && rowKey(local) === key) || matches.some(m => rowKey(m.row) === key);
      sources = matches.filter(m => !full || rowKey(m.row) === key);
      const own = local && (!full || rowKey(local) === key) ? local : undefined;
      if (!full && key !== legacyKey && sources.length + Number(!!own) > 1) {
        if (own) sources = [];
        else throw new Error('the short session key matches several project ledgers');
      }
      const row = own ?? sources[0]?.row;
      if (!row) return null;
      const moved = movedRow(row, key, project);
      // A retry can remove an identical source copy. Distinct snapshots have unknown overlap.
      if (sources.some(m => movedRow(m.row, key, project) !== moved)) {
        throw new Error('conflicting saved rows for this task in different projects');
      }
      let header = headerOf(csv);
      for (const source of sources) {
        if (!header || source.header.startsWith(header + ',')) header = source.header;
        else if (header !== source.header && !header.startsWith(source.header + ',')) throw new Error('incompatible ledger columns');
      }
      // Claim a short key at its source before copying it. A crash must not leave the short key available to a second session.
      for (const source of sources) {
        edit(source.from, csv => {
          const rows = ledgerRows(csv);
          const index = rows.indexOf(source.row);
          if (index < 0) throw new Error('source row changed while claiming the task');
          if (rowKey(source.row) === key) return null;
          source.row = fullKeyRow(source.row, key);
          rows[index] = source.row;
          return [source.header, ...rows, ''].join('\n');
        });
      }
      selected = header + '\n' + moved;
      if (own === moved && header === headerOf(csv)) return null;
      changed = true;
      if (own) rows[rows.indexOf(own)] = moved;
      else rows.push(moved);
      return [header, ...rows, ''].join('\n');
    }, matches.reduce((mode, source) => mode & source.mode, 0o666));
    // Publish the destination first. The same directory lock protects both writes.
    for (const { from, row } of sources) edit(from, csv => {
      const rows = ledgerRows(csv);
      const i = rows.indexOf(row);
      if (i < 0) throw new Error('source row changed while moving the task');
      rows.splice(i, 1);
      changed = true;
      return [headerOf(csv), ...rows, ''].join('\n');
    });
    return { csv: selected, changed };
  });
}

module.exports = { atomicWrite, updateLedger, upsertLedger, ledgerRows, rowKey, csvField, importUsageRef };

if (require.main === module) main();

async function main() {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (input.indexThreads) await require('./threads').indexThreads(input.dir, input.projects);
    else if (input.read && input.claimLegacy && input.project !== undefined) {
      const restored = adoptTask(input);
      if (restored.csv && input.projects) {
        try {
          const task = await require('./threads').indexThreads(path.dirname(input.file), input.projects, { key: input.key, restore: true });
          restored.workers = task?.agents?.filter(w => typeof w?.started === 'string').map(({ id, started, turns, tokens, agentMinutes }) =>
            ({ id, started, turns, tokens, agentMinutes }));
        } catch (e) { process.stderr.write('Board metadata unavailable: ' + e.message + '\n'); }
      }
      process.stdout.write(JSON.stringify(restored));
    }
    else if (input.read) process.stdout.write(readTask(input));
    else {
      const refresh = input.transcript && (prior => {
        try { return require('../ponytail-band-import').liveReceipt(input, prior); }
        catch (e) {
          // A missing transcript or unavailable receipt must not discard the live turn.
          process.stderr.write('Keeping prior import receipt: ' + e.message + '\n');
        }
      });
      input.row = upsertLedger(input.file, input.header, input.key, input.row, input.legacyKey, input.restoredKey, refresh);
      if (input.projects) {
        try { await require('./threads').indexThreads(path.dirname(input.file), input.projects, input); }
        catch (e) { process.stderr.write('Board metadata unavailable: ' + e.message + '\n'); }
      }
    }
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}
