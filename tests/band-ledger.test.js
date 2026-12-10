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
  const child = spawn(process.execPath, [helper], { stdio: ['pipe', 'ignore', 'pipe'] });
  child.stdin.end(JSON.stringify(input));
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

test('a live update upgrades the header and replaces only the matching session', t => {
  const file = path.join(tempDir(t), 'shop.csv');
  fs.writeFileSync(file, 'key,old\nother,keep\nsession,first\n');
  upsertLedger(file, HEADER, 'session', 'session,second');
  upsertLedger(file, HEADER, 'session', 'session,third');
  assert.equal(fs.readFileSync(file, 'utf8'), HEADER + '\nother,keep\nsession,third\n');
});

test('a failed token write releases the unfinished claim', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const write = t.mock.method(fs, 'writeFileSync', () => { throw new Error('token write failed'); });
  assert.throws(() => upsertLedger(file, HEADER, 'one', 'one,keep'), /token write failed/);
  write.mock.restore();
  assert.deepEqual(fs.readdirSync(dir), []);
  upsertLedger(file, HEADER, 'two', 'two,keep');
});

test('atomic replacement preserves the existing ledger mode under a stricter umask', { skip: process.platform === 'win32' }, t => {
  const file = path.join(tempDir(t), 'shop.csv');
  fs.writeFileSync(file, 'old\n');
  fs.chmodSync(file, 0o660);
  const mask = process.umask(0o077);
  try {
    atomicWrite(file, 'new\n');
  } finally {
    process.umask(mask);
  }
  assert.equal(fs.statSync(file).mode & 0o777, 0o660);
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

test('a fresh lock with a dead owner is reaped and the new write proceeds', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  fs.writeFileSync(path.join(dir, '.agy-band.lock'), `99999999:${Date.now()}:1\n`);
  upsertLedger(file, HEADER, 'new', 'new,written');
  assert.equal(fs.readFileSync(file, 'utf8'), `${HEADER}\nnew,written\n`);
  assert.deepEqual(fs.readdirSync(dir), ['shop.csv']);
});

test('a live owner keeps its lock even after a five-minute pause', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  const token = `${process.pid}:${Date.now() - 6 * 60 * 1000}:1\n`;
  fs.writeFileSync(lock, token);
  const writer = runWriter({ file, header: HEADER, key: 'new', row: 'new,written' });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(fs.readFileSync(lock, 'utf8'), token);
  assert.ok(!fs.existsSync(file));
  fs.unlinkSync(lock);
  await writer;
  assert.equal(fs.readFileSync(file, 'utf8'), `${HEADER}\nnew,written\n`);
});

test('writers recover an abandoned lock even if its previous reaper crashed', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  const past = new Date(Date.now() - 60000);
  fs.writeFileSync(lock, `99999999:${past.getTime()}:1\n`);
  fs.writeFileSync(lock + '.reap', ''); // Older adapters leave the guard empty.
  fs.utimesSync(lock + '.reap', past, past);
  await Promise.all(['one', 'two'].map(key => runWriter({ file, header: HEADER, key, row: `${key},kept` })));
  assert.deepEqual(fs.readFileSync(file, 'utf8').trimEnd().split('\n').sort(), [HEADER, 'one,kept', 'two,kept']);
  assert.deepEqual(fs.readdirSync(dir), ['shop.csv']);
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

test('a displaced writer recomputes its update from the peer’s completed row', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  fs.writeFileSync(file, 'original\n');
  let attempts = 0;
  updateLedger(file, current => {
    if (++attempts === 1) {
      fs.unlinkSync(lock);
      fs.writeFileSync(file, current + 'peer\n');
    }
    return current + 'local\n';
  });
  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\npeer\nlocal\n');
});

test('the recovery guard prevents a peer takeover at the final rename', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    // Both external adapters must exclusively create this guard before evicting a writer.
    assert.throws(() => fs.closeSync(fs.openSync(lock + '.reap', 'wx')), { code: 'EEXIST' });
    rename(source, target);
  });
  updateLedger(file, () => {
    const old = new Date(Date.now() - 6 * 60 * 1000);
    fs.utimesSync(lock, old, old);
    return HEADER + '\nlocal,kept\n';
  });
  assert.equal(fs.readFileSync(file, 'utf8'), HEADER + '\nlocal,kept\n');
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
