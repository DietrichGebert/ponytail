/**
 * #1759: the detached board-index builder holds a lock so several sessions do
 * not each start a full scan; a stale lock (dead owner) is replaced.
 * Run: node --test tests/band-board-index.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HELPER = path.join(__dirname, '..', 'hooks', 'band', 'board-index.mjs');

const run = (dir, projects) =>
  spawnSync(process.execPath, [HELPER, dir, projects], { encoding: 'utf8', timeout: 30000 });

test('builds the index, writes it, and releases the lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-1759-a-'));
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-1759-p-'));
  const lock = path.join(dir, 'board-threads.lock');

  const result = run(dir, projects);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(lock), false, 'the lock is released after the build');
  assert.equal(fs.existsSync(path.join(dir, 'board-threads.json')), true, 'the index is written');
  assert.equal(fs.existsSync(path.join(projects, '.claude')), false);
});

test('a lock held by a live process keeps the builder out', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-1759-b-'));
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-1759-p-'));
  const lock = path.join(dir, 'board-threads.lock');
  fs.writeFileSync(lock, String(process.pid));

  const before = fs.existsSync(path.join(dir, 'board-threads.json'));
  const result = run(dir, projects);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(dir, 'board-threads.json')), before, 'no build ran under a live lock');
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid), 'the live owner keeps the lock');
});

test('a stale lock older than the build age is replaced', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-1759-c-'));
  const projects = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-1759-p-'));
  const lock = path.join(dir, 'board-threads.lock');
  fs.writeFileSync(lock, String(999999999));
  // Windows cannot probe a dead pid with kill(pid, 0); age is the portable signal.
  const past = Date.now() - 31 * 60 * 1000;
  fs.utimesSync(lock, new Date(past), new Date(past));

  const result = run(dir, projects);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(lock), false, 'the builder released the lock it took over');
  assert.equal(fs.existsSync(path.join(dir, 'board-threads.json')), true, 'the build ran');
});
