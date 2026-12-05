const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

const { atomicWrite, updateLedger, upsertLedger } = require('../hooks/band/ledger');

const HEADER = 'key,value';
const helper = path.join(__dirname, '../hooks/band/ledger.js');
const tempDir = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const runWriter = input => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [helper, JSON.stringify(input)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', code => code === 0 ? resolve() : reject(new Error(`writer exited ${code}: ${stderr}`)));
});

test('concurrent live writers retain every row and clean up their locks', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const writers = Array.from({ length: 24 }, (_, i) => runWriter({ file, header: HEADER, key: `session-${i}`, row: `session-${i},${i}` }));
  await Promise.all(writers);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines[0], HEADER);
  assert.equal(lines.length, 25);
  for (let i = 0; i < 24; i++) assert.ok(lines.includes(`session-${i},${i}`), `missing writer ${i}`);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['shop.csv']);
});

test('an importer-style merge and a live upsert share one critical section', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  upsertLedger(file, HEADER, 'old', 'old,kept');
  const live = runWriter({ file, header: HEADER, key: 'live', row: 'live,kept' });
  updateLedger(file, existing => {
    assert.ok(existing.includes('old,kept'));
    return existing + 'imported,kept\n';
  });
  await live;
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes('old,kept'));
  assert.ok(text.includes('imported,kept'));
  assert.ok(text.includes('live,kept'));
  assert.equal(text.split('\n').filter(line => line === 'old,kept').length, 1);
});

test('a dead owner’s old lock is reaped and the new write proceeds', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  fs.writeFileSync(path.join(dir, '.agy-band.lock'), `99999999:${Date.now() - 20000}:1\n`);
  upsertLedger(file, HEADER, 'new', 'new,written');
  assert.equal(fs.readFileSync(file, 'utf8'), `${HEADER}\nnew,written\n`);
  assert.deepEqual(fs.readdirSync(dir), ['shop.csv']);
});

test('a live owner’s fresh lock is not removed', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  fs.writeFileSync(lock, `${process.pid}:${Date.now()}:1\n`);
  const writer = runWriter({ file, header: HEADER, key: 'new', row: 'new,written' });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(fs.existsSync(lock));
  assert.ok(!fs.existsSync(file));
  fs.unlinkSync(lock);
  await writer;
  assert.equal(fs.readFileSync(file, 'utf8'), `${HEADER}\nnew,written\n`);
});

test('a failed publication preserves the old ledger and removes the temp file', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  fs.writeFileSync(file, `${HEADER}\nold,kept\n`);
  const renameSync = fs.renameSync;
  fs.renameSync = () => { throw new Error('injected rename failure'); };
  try {
    assert.throws(() => atomicWrite(file, `${HEADER}\nnew,lost\n`), /injected rename failure/);
  } finally {
    fs.renameSync = renameSync;
  }
  assert.equal(fs.readFileSync(file, 'utf8'), `${HEADER}\nold,kept\n`);
  assert.deepEqual(fs.readdirSync(dir), ['shop.csv']);
});

test('a failed merge releases the lock without replacing the ledger', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  fs.writeFileSync(file, `${HEADER}\nold,kept\n`);
  assert.throws(() => updateLedger(file, () => { throw new Error('injected merge failure'); }), /injected merge failure/);
  assert.equal(fs.readFileSync(file, 'utf8'), `${HEADER}\nold,kept\n`);
  assert.deepEqual(fs.readdirSync(dir), ['shop.csv']);
});
