const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

const { adoptTask, atomicWrite, updateLedger, upsertLedger } = require('../hooks/band/ledger');

const HEADER = 'key,value';
const helper = path.join(__dirname, '../hooks/band/ledger.js');
const tempDir = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-ledger-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A retired shared inode is immediately available to either external adapter.
function assertReleased(dir, expected) {
  const files = fs.readdirSync(dir).filter(name => {
    if (!['.agy-band.lock', '.agy-band.lock.reap'].includes(name)) return true;
    assert.equal(fs.statSync(path.join(dir, name)).mtimeMs, Date.UTC(1980, 0, 1));
    return false;
  });
  assert.deepEqual(files.sort(), expected);
}

const runWriter = input => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [helper], { stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.end(JSON.stringify(input));
  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`writer exited ${code}: ${stderr}`)));
});

test('concurrent live writers retain every row and release their locks', async t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const writers = Array.from({ length: 24 }, (_, i) => runWriter({ file, header: HEADER, key: `session-${i}`, row: `session-${i},${i}` }));
  await Promise.all(writers);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines[0], HEADER);
  assert.equal(lines.length, 25);
  for (let i = 0; i < 24; i++) assert.ok(lines.includes(`session-${i},${i}`), `missing writer ${i}`);
  assertReleased(dir, ['shop.csv']);
});

test('a live update upgrades the header and replaces only the matching session', t => {
  const file = path.join(tempDir(t), 'shop.csv');
  fs.writeFileSync(file, 'key,old\nother,keep\nsession,first\n');
  upsertLedger(file, HEADER, 'session', 'session,second');
  upsertLedger(file, HEADER, 'session', 'session,third');
  assert.equal(fs.readFileSync(file, 'utf8'), HEADER + '\nother,keep\nsession,third\n');
});

test('a resumed legacy row migrates once and colliding full IDs keep separate rows', async t => {
  const file = path.join(tempDir(t), 'shop.csv');
  const legacyKey = 'abcd1234-7';
  const first = 'abcd1234-1111-4111-8111-111111111111-7';
  const second = 'abcd1234-2222-4222-8222-222222222222-7';
  const old = `${legacyKey},previous\rname`;
  const other = 'abcd1234-8,"other task\nwith a second line"';
  fs.writeFileSync(file, [HEADER, old, other, ''].join('\n'));
  const save = (key, name, restoredKey = null) => runWriter({ file, header: HEADER, key, legacyKey, restoredKey, row: `${key},${name}` });
  const before = fs.readFileSync(file, 'utf8');
  await assert.rejects(save(first, 'new turn only'), /could be restored/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const read = (key, claimLegacy) => runWriter({ read: true, file, key, legacyKey, claimLegacy });
  assert.equal(await read(first, false), HEADER + '\n' + old);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  // Both sessions start before either completes a turn. Only one can inherit the old work.
  const [a, b] = await Promise.all([read(first, true), read(second, true)]);
  const [winner, otherSession] = a ? [first, second] : [second, first];
  assert.deepEqual([a, b].sort(), ['', HEADER + '\n' + winner + ',previous\rname']);
  await assert.rejects(save(otherSession, 'stale totals', legacyKey), /could be restored/);
  await save(winner, '"previous\rname"', winner);
  await save(otherSession, 'second');
  assert.equal(fs.readFileSync(file, 'utf8'), [HEADER, other, `${winner},"previous\rname"`, `${otherSession},second`, ''].join('\n'));

  // If both formats exist, a full-ID update must leave the ambiguous short row alone.
  fs.appendFileSync(file, old + '\n');
  await save(winner, 'updated', winner);
  assert.equal(fs.readFileSync(file, 'utf8'), [HEADER, other, `${otherSession},second`, old, `${winner},updated`, ''].join('\n'));
});

test('a failed token write releases the unfinished claim', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const write = t.mock.method(fs, 'writeSync', () => { throw new Error('token write failed'); });
  assert.throws(() => upsertLedger(file, HEADER, 'one', 'one,keep'), /token write failed/);
  write.mock.restore();
  assertReleased(dir, []);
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
  assertReleased(dir, ['shop.csv']);
});

test('a live owner keeps its lock even after a five-minute pause', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  const issued = Date.now();
  const token = `${process.pid}:${issued}:1\n`;
  fs.writeFileSync(lock, token);
  fs.utimesSync(lock, new Date(issued), new Date(issued));
  t.mock.method(Date, 'now', () => issued + 6 * 60 * 1000);
  const waited = t.mock.method(Atomics, 'wait', () => {
    assert.equal(fs.readFileSync(lock, 'utf8'), token);
    assert.ok(!fs.existsSync(file));
    fs.unlinkSync(lock);
  });
  upsertLedger(file, HEADER, 'new', 'new,written');
  assert.equal(waited.mock.callCount(), 1);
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
  assertReleased(dir, ['shop.csv']);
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
  assertReleased(dir, ['shop.csv']);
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

test('a peer resuming an old guard removal cancels a newly staged CSV before it reads', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  const guard = lock + '.reap';
  const rename = fs.renameSync;
  fs.writeFileSync(file, 'original\n');
  let publishes = 0;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === file && ++publishes === 1) {
      // The peer saw the retired guard before staging and resumes after the token check.
      fs.unlinkSync(guard);
      fs.unlinkSync(lock);
      if (Date.now() - fs.statSync(source).mtimeMs > 15000) fs.unlinkSync(source);
      fs.appendFileSync(file, 'peer\n');
    }
    return rename(source, target);
  });
  const began = Date.now();
  updateLedger(file, current => current + 'local\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\npeer\nlocal\n');
  assert.equal(publishes, 2);
  assert.ok(fs.statSync(file).mtimeMs >= began - 1000);
  assertReleased(dir, ['shop.csv']);
});

test('a failed merge releases the lock without replacing the ledger', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  fs.writeFileSync(file, `${HEADER}\nold,kept\n`);
  assert.throws(() => updateLedger(file, () => { throw new Error('injected merge failure'); }), /injected merge failure/);
  assert.equal(fs.readFileSync(file, 'utf8'), `${HEADER}\nold,kept\n`);
  assertReleased(dir, ['shop.csv']);
});

test('a process with the same PID cannot own a claim from a previous boot', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  const old = new Date(Date.now() - (os.uptime() + 60) * 1000);
  fs.writeFileSync(lock, `${process.pid}:${old.getTime()}:1\n`);
  fs.utimesSync(lock, old, old);
  upsertLedger(file, HEADER, 'session', 'session,kept');
  assert.equal(fs.readFileSync(file, 'utf8'), HEADER + '\nsession,kept\n');
});

test('release cannot remove or retire a peer that replaced the shared claim', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  const peer = `${process.pid}:${Date.now()}:98765\n`;
  const retire = fs.futimesSync;
  let replaced = false;
  t.mock.method(fs, 'futimesSync', (fd, ...args) => {
    if (!replaced && fs.existsSync(file) && fs.statSync(lock).ino === fs.fstatSync(fd).ino) {
      // The old writer has published and is about to release its original descriptor.
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, peer, { flag: 'wx' });
      replaced = true;
    }
    retire(fd, ...args);
  });
  upsertLedger(file, HEADER, 'local', 'local,kept');
  assert.ok(replaced);
  assert.equal(fs.readFileSync(lock, 'utf8'), peer);
  assert.ok(Date.now() - fs.statSync(lock).mtimeMs < 15000);
});

test('a peer that expires the guard and sweeps the staged CSV forces a fresh merge', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  fs.writeFileSync(file, 'original\n');
  const rename = fs.renameSync;
  let publishes = 0;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === file && ++publishes === 1) {
      fs.unlinkSync(lock + '.reap');
      fs.unlinkSync(lock);
      fs.unlinkSync(source);
      fs.appendFileSync(file, 'peer\n');
    }
    return rename(source, target);
  });
  updateLedger(file, existing => existing + 'local\n');
  assert.equal(publishes, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\npeer\nlocal\n');
});

test('a crashed local writer and a crashed waiter leave the next writer free to commit', t => {
  const dir = tempDir(t);
  const marker = `99999999_${Date.now()}_ufJqsp`;
  for (const name of ['.ponytail-writer', '.ponytail-writer.' + marker]) {
    const directory = path.join(dir, name);
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, marker), '');
  }
  upsertLedger(path.join(dir, 'shop.csv'), HEADER, 'local', 'local,kept');
  assertReleased(dir, ['shop.csv']);
});

test('a late token in an empty primary claim belongs to the adapter that created it', t => {
  const dir = tempDir(t);
  const file = path.join(dir, 'shop.csv');
  const lock = path.join(dir, '.agy-band.lock');
  const token = `${process.pid}:${Date.now()}:98765\n`;
  fs.writeFileSync(file, 'original\n');
  fs.writeFileSync(lock, '');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  const inode = fs.statSync(lock).ino;
  const read = fs.readFileSync;
  let peerRead;
  t.mock.method(fs, 'readFileSync', (source, ...args) => {
    const data = read(source, ...args);
    if (peerRead === undefined && typeof source === 'number' && data === '' && fs.fstatSync(source).ino === inode) {
      // The adapter resumes after the local writer observed an old, empty claim.
      fs.writeFileSync(lock, token);
      peerRead = read(file, 'utf8');
    }
    return data;
  });
  let attempts = 0;
  updateLedger(file, current => {
    if (++attempts === 1) {
      fs.writeFileSync(file, peerRead + 'peer\n');
      if (read(lock, 'utf8') === token) fs.unlinkSync(lock);
    }
    return current + 'local\n';
  });
  assert.equal(fs.readFileSync(file, 'utf8'), 'original\npeer\nlocal\n');
  assert.equal(attempts, 2);
});

test("a task row left in another project's ledger moves into this one, once, and the other rows stay", async t => {
  const dir = tempDir(t);
  const own = path.join(dir, 'shop.csv');
  const old = path.join(dir, 'old.csv');
  const row = 's1-0,1970-01-01 00:00,old,"Fix the cart,\nagain",0.50,3,12.0,9000,100';
  fs.writeFileSync(own, `${HEADER}\nmine-1,keep\n`);
  fs.writeFileSync(old, `${HEADER}\nother-1,stay\n${row}\n`);

  const moved = await runWriter({ adopt: true, file: own, from: old, key: 's1-0', legacyKey: 's1-0' });
  assert.equal(moved, `${HEADER}\n${row}`);
  assert.equal(fs.readFileSync(own, 'utf8'), `${HEADER}\nmine-1,keep\n${row}\n`);
  assert.equal(fs.readFileSync(old, 'utf8'), `${HEADER}\nother-1,stay\n`);
  assertReleased(dir, ['old.csv', 'shop.csv']);

  // Nothing left to move: the second call changes nothing.
  assert.equal(adoptTask({ file: own, from: old, key: 's1-0', legacyKey: 's1-0' }), '');
  assert.equal(fs.readFileSync(old, 'utf8'), `${HEADER}\nother-1,stay\n`);
});

test('a moved task row lands in a project that has no ledger yet, and an old short key still matches', t => {
  const dir = tempDir(t);
  const own = path.join(dir, 'new.csv');
  const old = path.join(dir, 'old.csv');
  fs.writeFileSync(old, `${HEADER}\nabcdefgh-0,legacy\n`);
  const moved = adoptTask({ file: own, from: old, key: 'abcdefgh-1234-0', legacyKey: 'abcdefgh-0' });
  assert.equal(moved, `${HEADER}\nabcdefgh-0,legacy`);
  assert.equal(fs.readFileSync(own, 'utf8'), `${HEADER}\nabcdefgh-0,legacy\n`);
  assert.equal(fs.readFileSync(old, 'utf8'), `${HEADER}\n`);
});
