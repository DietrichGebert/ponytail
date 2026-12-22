#!/usr/bin/env node
// #1759: openBoard used to run the full thread index under the caller's default
// 30 s limit; on a large history the scan was killed and nothing from the
// attempt was kept, so the board could never refresh its thread details. This
// helper is spawned detached from `openBoard` and builds the index without a
// limit. A lock keeps several sessions from each starting a scan.
import fs from 'node:fs';
import path from 'node:path';

const [dir, projects] = process.argv.slice(2);
if (!dir || !projects) process.exit(0);

const lock = path.join(dir, 'board-threads.lock');
// A build can legitimately run for minutes; past this age the lock's owner is
// presumed dead even when the platform cannot probe it (Windows kill(pid, 0)).
const STALE_MS = 30 * 60 * 1000;
fs.mkdirSync(dir, { recursive: true });

const takeLock = () => {
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    return false; // another build won the race
  }
};

let recent = true;
try {
  const owner = Number(fs.readFileSync(lock, 'utf8'));
  try {
    process.kill(owner, 0);
    process.exit(0); // a live owner keeps this one out
  } catch (e) {
    if (e.code === 'EPERM') process.exit(0); // alive
    // ESRCH (or a platform whose probe cannot tell): fall through to the age check.
  }
  recent = Date.now() - fs.statSync(lock).mtimeMs < STALE_MS;
} catch {
  // No readable lock: take it below.
}
if (recent) {
  if (!takeLock()) process.exit(0);
} else {
  // The lock outlived its build: take it over.
  fs.unlinkSync(lock);
  if (!takeLock()) process.exit(0);
}

let released = false;
const release = () => {
  if (released) return;
  released = true;
  try { fs.unlinkSync(lock); } catch { /* already gone */ }
};
process.on('exit', release);

try {
  const { indexThreads } = await import('./threads.js');
  await indexThreads(dir, projects);
} finally {
  release();
}
