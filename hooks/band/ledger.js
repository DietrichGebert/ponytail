#!/usr/bin/env node
// Serializes every writer of a project ledger, including ponytail-codex-band and
// ponytail-agy-band, and publishes complete files so readers never see a partial CSV.

const fs = require('fs');
const path = require('path');

const LOCK = '.agy-band.lock';
const STALE_MS = 15 * 1000;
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

function readLock(lock) {
  try {
    return fs.readFileSync(lock, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function abandoned(lock) {
  const text = readLock(lock);
  if (text === null) return null;
  const match = /^(\d+):(\d+):(\d+)\n?$/.exec(text);
  if (match) return Date.now() - Number(match[2]) > STALE_MS && !pidAlive(Number(match[1])) ? text : null;
  // Older adapters create empty recovery guards and can die before filling a lock.
  const stat = fs.statSync(lock, { throwIfNoEntry: false });
  return stat && Date.now() - stat.mtimeMs > STALE_MS ? text : null;
}

function claim(lock, token) {
  let fd;
  try {
    fd = fs.openSync(lock, 'wx', 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeFileSync(fd, token);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

function withLock(lock, deadline, fn) {
  const token = `${process.pid}:${Date.now()}:${++sequence}\n`;
  const guard = lock + '.reap';
  for (;;) {
    if (claim(lock, token)) {
      try {
        // A reaper may already have seen the empty file before claim wrote the PID.
        if (fs.existsSync(guard)) withLock(guard, deadline, () => {});
        if (readLock(lock) === token) return fn(token);
      } finally {
        if (readLock(lock) === token) fs.unlinkSync(lock);
      }
    } else {
      const dead = abandoned(lock);
      if (dead !== null) {
        // A crashed reaper is another dead owner. Its own guard serializes cleanup.
        withLock(guard, deadline, () => {
          if (abandoned(lock) === dead) fs.unlinkSync(lock);
        });
      }
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${lock}`);
    sleep(10);
  }
}

function atomicWrite(file, text, beforePublish) {
  const temp = `${file}.tmp.${process.pid}.${Date.now()}.${++sequence}`;
  let fd;
  try {
    let mode = 0o666;
    try { mode = fs.statSync(file).mode & 0o777; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fd = fs.openSync(temp, 'wx', mode);
    fs.writeFileSync(fd, text, 'utf8');
    fs.closeSync(fd);
    fd = undefined;
    if (beforePublish) beforePublish();
    fs.renameSync(temp, file);
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(temp); } catch {}
    throw e;
  }
}

function updateLedger(file, update) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, LOCK);
  withLock(lock, Date.now() + TIMEOUT_MS, token => {
    let existing = '';
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const result = update(existing);
    if (result !== null) atomicWrite(file, result, () => {
      // Older adapters can expire a live writer. Discard its stale snapshot.
      if (readLock(lock) !== token) throw new Error(`lost ledger lock: ${lock}`);
    });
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
