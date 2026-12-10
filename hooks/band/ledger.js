#!/usr/bin/env node
// Serializes every writer of a project ledger, including ponytail-codex-band and
// ponytail-agy-band, and publishes complete files so readers never see a partial CSV.

const fs = require('fs');
const path = require('path');

const LOCK = '.agy-band.lock';
const STALE_MS = 15 * 1000;
const TIMEOUT_MS = STALE_MS + 5 * 1000;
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
  if (match) return pidAlive(Number(match[1])) ? null : text;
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
  } catch (e) {
    // A reaper may have replaced a partially initialized lock while we were paused.
    const mine = fs.fstatSync(fd);
    const current = fs.statSync(lock, { throwIfNoEntry: false });
    if (current && mine.dev === current.dev && mine.ino === current.ino) fs.unlinkSync(lock);
    throw e;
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

function atomicWrite(file, text, publish = fs.renameSync) {
  const temp = `${file}.tmp.${process.pid}.${Date.now()}.${++sequence}`;
  const prior = fs.statSync(file, { throwIfNoEntry: false });
  const mode = prior ? prior.mode & 0o777 : 0o666;
  const fd = fs.openSync(temp, 'wx', mode);
  try {
    try {
      if (prior) fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, text, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    publish(temp, file);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
}

// A peer can die after evicting an expired writer but before sweeping its temp.
// Cancel such a writer before reading its last committed CSV, as both adapters do.
function discardStaleWrites(file) {
  const dir = path.dirname(file);
  const prefix = path.basename(file) + '.tmp.';
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith(prefix) || !/^\d+\.\d+\.\d+$/.test(name.slice(prefix.length))) continue;
    const temp = path.join(dir, name);
    const stat = fs.statSync(temp, { throwIfNoEntry: false });
    if (stat?.isFile() && Date.now() - stat.mtimeMs > STALE_MS) fs.rmSync(temp, { force: true });
  }
}

function updateLedger(file, update) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, LOCK);
  const displaced = new Error(`lost ledger lock: ${lock}`);
  const write = () => withLock(lock, Date.now() + TIMEOUT_MS, token => {
    discardStaleWrites(file);
    let existing = '';
    try {
      existing = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const result = update(existing);
    if (result === null) return;
    atomicWrite(file, result, temp => {
      // Peers must take .reap to evict a writer. Stage first so a peer expiring
      // even this guard sweeps the older temp before reading the ledger.
      withLock(lock + '.reap', Date.now() + TIMEOUT_MS, () => {
        if (readLock(lock) !== token) throw displaced;
        try {
          fs.renameSync(temp, file);
        } catch (e) {
          if (e.code === 'ENOENT' && readLock(lock) !== token) throw displaced;
          throw e;
        }
      });
    });
  });
  try {
    write();
  } catch (e) {
    if (e !== displaced) throw e;
    write(); // Merge once more from the CSV actually published by the peer.
  }
}

function upsertLedger(file, header, key, row) {
  updateLedger(file, existing => {
    const rows = existing.split('\n').filter(line => line !== '' && !line.startsWith('key,') && !line.startsWith(`${key},`));
    return [header, ...rows, row].join('\n') + '\n';
  });
}

if (require.main === module) {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    upsertLedger(input.file, input.header, input.key, input.row);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { atomicWrite, updateLedger, upsertLedger };
