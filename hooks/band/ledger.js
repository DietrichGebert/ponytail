#!/usr/bin/env node
// Serializes every writer of a project ledger, including ponytail-codex-band and
// ponytail-agy-band, and publishes complete files so readers never see a partial CSV.

const fs = require('fs');
const path = require('path');

const LOCK = '.agy-band.lock';
const STALE_MS = 15 * 1000;
const LIVE_LIMIT_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10 * 1000;
let sequence = 0;

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function lockState(lock, now) {
  let text;
  try {
    text = fs.readFileSync(lock, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const match = /^(\d+):(\d+):(\d+)\n?$/.exec(text);
  let at;
  if (match) {
    at = Number(match[2]);
  } else {
    // A crash between exclusive creation and writing the token leaves an empty lock.
    try {
      at = fs.statSync(lock).mtimeMs;
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  const age = now - at;
  const pid = match ? Number(match[1]) : 0;
  return { text, stale: age > LIVE_LIMIT_MS || (age > STALE_MS && !pidAlive(pid)) };
}

// Only one waiter may decide that a lock is abandoned. Re-read it under the reap
// lock so a newly acquired lock is never removed using an old observation.
function reap(lock, expected) {
  const guard = `${lock}.reap`;
  let fd;
  try {
    fd = fs.openSync(guard, 'wx', 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    const current = lockState(lock, Date.now());
    if (!current || current.text !== expected || !current.stale) return false;
    fs.unlinkSync(lock);
    return true;
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(guard);
  }
}

function acquire(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, LOCK);
  const token = `${process.pid}:${Date.now()}:${++sequence}\n`;
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, token, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        // Another owner may replace a lock only after it was reaped. Do not remove
        // that owner's lock when releasing an expired one.
        try {
          if (fs.readFileSync(lock, 'utf8') === token) fs.unlinkSync(lock);
        } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
      };
    } catch (e) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
        try { fs.unlinkSync(lock); } catch {}
      }
      if (e.code !== 'EEXIST') throw e;
    }
    const current = lockState(lock, Date.now());
    if (current?.stale) reap(lock, current.text);
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${lock}`);
    sleep(10);
  }
}

function withLedgerLock(dir, fn) {
  const release = acquire(dir);
  try {
    return fn();
  } finally {
    release();
  }
}

function atomicWrite(file, text) {
  const temp = `${file}.tmp.${process.pid}.${Date.now()}.${++sequence}`;
  let fd;
  try {
    let mode = 0o666;
    try { mode = fs.statSync(file).mode & 0o777; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fd = fs.openSync(temp, 'wx', mode);
    fs.writeFileSync(fd, text, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, file);
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(temp); } catch {}
    throw e;
  }
}

function updateLedger(file, update) {
  const dir = path.dirname(file);
  return withLedgerLock(dir, () => {
    let existing = '';
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const result = update(existing);
    if (result !== null) atomicWrite(file, result);
  });
}

function upsertLedger(file, header, key, row) {
  updateLedger(file, existing => {
    const rows = existing.split('\n').filter(line => line !== '' && !line.startsWith('key,') && !line.startsWith(`${key},`));
    return [header, ...rows, row].join('\n') + '\n';
  });
}

if (require.main === module) {
  try {
    const input = JSON.parse(process.argv[2]);
    upsertLedger(input.file, input.header, input.key, input.row);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { atomicWrite, updateLedger, upsertLedger };
