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

const { CSV_HEADER } = require('../hooks/ponytail-band-import');

test('moving a live task preserves both ledgers, its import receipt and its next turn', async t => {
  const dir = tempDir(t);
  const own = path.join(dir, 'shop.csv'), old = path.join(dir, 'old.csv');
  const receipt = 'v2.' + 'a'.repeat(64);
  const row = `s1-0,2026-10-10 10:00,old,"Fix the cart,\nagain",0.50,3,12.0,9000,100,,0,0,0,not run,full,model,${receipt}`;
  const other = 'other-1,2026-10-10 10:00,old,Other,0.10,1,1.0,10,1,,0,0,0,not run,full';
  const mine = other.replace('other-1', 'mine-1').replace(',old,', ',shop,');
  fs.writeFileSync(old, [CSV_HEADER, other, row, ''].join('\n'));
  fs.writeFileSync(own, [CSV_HEADER, mine, ''].join('\n'));
  const request = { file: own, read: true, claimLegacy: true, key: 's1-0', legacyKey: 's1-0', project: 'shop' };
  const moved = row.replace(',old,', ',shop,');
  assert.deepEqual(JSON.parse(await runWriter(request)), { csv: CSV_HEADER + '\n' + moved, changed: true });
  assert.equal(fs.readFileSync(old, 'utf8'), [CSV_HEADER, other, ''].join('\n'));
  assert.equal(fs.readFileSync(own, 'utf8'), [CSV_HEADER, mine, moved, ''].join('\n'));

  // As after an interruption between publishing the destination and removing the source.
  fs.appendFileSync(old, row + '\n');
  assert.deepEqual(JSON.parse(await runWriter(request)), { csv: CSV_HEADER + '\n' + moved, changed: true });
  assert.equal(fs.readFileSync(old, 'utf8'), [CSV_HEADER, other, ''].join('\n'));
  assert.equal(JSON.parse(await runWriter(request)).changed, false);
  const next = moved.replace('3,12.0,9000,100', '4,13.0,9044,110');
  await runWriter({ file: own, header: CSV_HEADER, key: 's1-0', row: next.slice(0, -receipt.length), restoredKey: 's1-0' });
  assert.equal(fs.readFileSync(own, 'utf8'), [CSV_HEADER, mine, next, ''].join('\n'));
  assertReleased(dir, ['old.csv', 'shop.csv']);
});

test('moving a short key claims it before a colliding session can resume', async t => {
  const dir = tempDir(t);
  const old = path.join(dir, 'old.csv');
  fs.writeFileSync(old, HEADER + '\nabcdefgh-0,legacy\n');
  if (process.platform !== 'win32') fs.chmodSync(old, 0o600);
  const requests = ['first', 'second'].map(id => ({
    file: path.join(dir, id + '.csv'), read: true, claimLegacy: true, key: `abcdefgh-${id}-0`, legacyKey: 'abcdefgh-0', project: id,
  }));
  const restored = (await Promise.all(requests.map(runWriter))).map(text => JSON.parse(text).csv);
  assert.equal(restored.filter(Boolean).length, 1);
  const i = restored.findIndex(Boolean);
  assert.equal(restored[i], HEADER + '\n' + requests[i].key + ',legacy');
  assert.equal(fs.readFileSync(requests[i].file, 'utf8'), restored[i] + '\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(requests[i].file).mode & 0o777, 0o600 & ~process.umask());
  assert.equal(fs.readFileSync(old, 'utf8'), HEADER + '\n');
});

test('distinct snapshots of the same key are preserved if their overlap is unknown', async t => {
  const dir = tempDir(t);
  const old = path.join(dir, 'old.csv'), file = path.join(dir, 'shop.csv');
  fs.writeFileSync(old, HEADER + '\ns-1,old totals\n');
  fs.writeFileSync(file, HEADER + '\ns-1,new totals\n');
  await assert.rejects(runWriter({ file, read: true, claimLegacy: true, key: 's-1', legacyKey: 's-1', project: 'shop' }), /conflicting saved rows/);
  assert.equal(fs.readFileSync(old, 'utf8'), HEADER + '\ns-1,old totals\n');
  assert.equal(fs.readFileSync(file, 'utf8'), HEADER + '\ns-1,new totals\n');
});

const boardRow = key => key + ',2026-10-01 10:00,shop,same-title,1,1,5.0,100,0,,,,,,full,test,';

test('the board indexes only recorded chats, their workers and benchmark series without editing CSVs', async t => {
  const dir = tempDir(t), projects = path.join(dir, 'projects');
  const chat = '11111111-2222-4333-8444-555555555555', run = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const file = path.join(dir, 'shop.csv');
  const csv = [CSV_HEADER, boardRow('11111111-1'), boardRow('aaaaaaaa-2'), ''].join('\n');
  fs.writeFileSync(file, csv);
  const logs = path.join(projects, '-repo-shop'), workers = path.join(logs, chat, 'subagents');
  fs.mkdirSync(workers, { recursive: true });
  const transcript = path.join(logs, chat + '.jsonl');
  fs.writeFileSync(transcript, 'private conversation');
  fs.writeFileSync(path.join(logs, 'another-chat.jsonl'), '');
  fs.writeFileSync(path.join(workers, 'agent-one.jsonl'), 'private prompt');
  fs.writeFileSync(path.join(workers, 'agent-one.meta.json'), '{');
  fs.writeFileSync(path.join(workers, 'agent-two.meta.json'), JSON.stringify({ parentAgentId: 'one', description: 'Check the chart', prompt: 'private' }));
  const bench = path.join(projects, '-tmp-ponytail-bench-20261212-120001-from-' + chat + '-random-case--ponytail--opus--1');
  fs.mkdirSync(bench);
  fs.writeFileSync(path.join(bench, run + '.jsonl'), '');
  const index = path.join(dir, 'board-threads.json');
  const read = () => JSON.parse(fs.readFileSync(index, 'utf8'));
  await runWriter({ indexThreads: true, dir, projects });
  assert.equal(fs.readFileSync(file, 'utf8'), csv);
  assert.deepEqual(Object.keys(read()).sort(), [chat, run]);
  assert.deepEqual(read()[run], { batch: '20261212-120001', parent: chat });
  assert.deepEqual(read()[chat].agents.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: 'one' }, { id: 'two', description: 'Check the chart', parentAgentId: 'one' },
  ]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(index).mode & 0o077, 0);
  const live = { file, header: CSV_HEADER, projects, key: chat + '-1', row: boardRow(chat + '-1').replace(',1,5.0,', ',2,5.0,'), workers: [{ id: 'one' }, { id: 'three' }] };
  await runWriter({ ...live, transcript });
  await runWriter(live);
  assert.deepEqual(read()[chat].agents.map(a => a.id).sort(), ['one', 'three', 'two']);
  assert.equal(read()[chat].agents.find(a => a.id === 'two').parentAgentId, 'one');
  assert.equal(read()[run].parent, chat);
  fs.unlinkSync(file);
  await runWriter({ indexThreads: true, dir, projects });
  assert.deepEqual(read(), {});
});

test('a worker log ahead of its live save cannot replace completed usage on refresh', async t => {
  const dir = tempDir(t), projects = path.join(dir, 'projects'), folder = path.join(projects, 'shop');
  const sub = path.join(folder, 'chat', 'subagents'), transcript = path.join(folder, 'chat.jsonl');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(transcript, '');
  const worker = { id: 'one', started: '2026-10-01 10:00', turns: 1, tokens: 11, agentMinutes: 1 };
  const row = 'chat-1,2026-10-01 10:00,shop,task,1,1,2.0,22,0,,,,,,full,test,';
  const reply = { type: 'assistant', timestamp: '2026-10-01T10:01:00Z', message: { id: 'm', model: 'test', usage: { input_tokens: 511 } } };
  fs.writeFileSync(path.join(sub, 'agent-one.jsonl'), JSON.stringify(reply));
  const file = path.join(dir, 'shop.csv');
  await runWriter({ dir, file, header: CSV_HEADER, key: 'chat-1', row, transcript, workers: [worker], projects });
  const resumed = await runWriter({ file, key: 'chat-1', legacyKey: 'chat-1', projects, read: true, claimLegacy: true, project: 'shop' });
  assert.deepEqual(JSON.parse(resumed).workers, [worker]);
  reply.message.usage.input_tokens = 3;
  fs.writeFileSync(path.join(sub, 'agent-two.jsonl'), JSON.stringify(reply));
  await runWriter({ indexThreads: true, dir, projects });
  const { chat } = JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'));
  assert.deepEqual(chat.agents.map(w => [w.id, w.tokens]), [['one', 11], ['two', null]]);
  const updated = { ...worker, turns: 2, tokens: 33 };
  await runWriter({ file: path.join(dir, 'shop.csv'), header: CSV_HEADER,
    key: 'chat-1', row: row.replace(',22,', ',44,'), transcript, workers: [updated], projects });
  await runWriter({ indexThreads: true, dir, projects });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8')).chat.agents[0].tokens, 33);
  await runWriter({ file: path.join(dir, 'shop.csv'), header: CSV_HEADER,
    key: 'chat-2', row: row.replace('chat-1', 'chat-2').replace(',1,2.0,22,', ',2,2.0,55,'), transcript, workers: [], projects });
  await runWriter({ indexThreads: true, dir, projects });
  const next = JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8')).chat;
  assert.equal(next.liveKey, 'chat-2');
  assert.ok(next.agents.every(w => !w.completed && w.tokens === null));
});

test('the board can show a worker log without adding it to an older save or restoring it', async t => {
  const { navigation } = await import('../hooks/band/navigation.mjs');
  const dir = tempDir(t), projects = path.join(dir, 'projects'), file = path.join(dir, 'shop.csv');
  const key = 'chat-1', request = { file, key, legacyKey: key, projects, read: true, claimLegacy: true, project: 'shop' };
  const prompt = time => ({ type: 'user', turnOrigin: 'human', timestamp: '2026-10-01T10:' + time + 'Z' });
  const reply = (time, id, tokens) => ({ type: 'assistant', timestamp: '2026-10-01T10:' + time + 'Z',
    message: { id, model: 'test', usage: { input_tokens: tokens } } });
  const write = (file, rows) => fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n'));
  const root = path.join(projects, 'shop'), main = [prompt('00:00'), reply('00:10', 'main', 120)];
  const worker = [...main, prompt('01:00'), reply('07:06', 'review', 31)];
  const copies = ['shop', 'tree'].map(project => {
    const sub = path.join(projects, project, 'chat', 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const log = path.join(sub, 'agent-review.jsonl');
    write(log, worker);
    return log;
  });
  const { workerLog } = require('../hooks/ponytail-band-import');
  assert.equal(workerLog(copies, 'review', { timeline: [] }).versions, undefined);
  const refresh = async () => {
    await runWriter({ indexThreads: true, dir, projects });
    const { chat } = JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'));
    return navigation([{ ...chat, id: 'chat', project: 'shop', started: '2026-10-01 10:00', tokens: 100 }]);
  };
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key), ''].join('\n'));
  write(path.join(root, 'chat.jsonl'), [...main, prompt('00:30')]);
  write(copies[1], [...main, prompt('00:10'), reply('00:20', 'early', 11), ...worker.slice(2)]);
  const mixed = (await refresh()).projects[0].children[0].children[0];
  assert.deepEqual(mixed.rows.map(r => [r.turns, r.tokens, r.agentMinutes * 60]), [[2, 42, 376]]);
  write(path.join(root, 'chat.jsonl'), [...main, prompt('05:00')]);
  write(copies[0], [prompt('01:00'), reply('02:00', 'review', 31)]);
  write(copies[1], [reply('02:00', 'review', 31), reply('08:00', 'review', 42)]);
  const updatedWorker = (await refresh()).projects[0].children[0].children[0];
  assert.deepEqual(updatedWorker.rows.map(r => [r.turns, r.tokens]), [[1, 42]]);
  for (const log of copies) write(log, worker);
  for (const id of ['a', 'z']) {
    const copy = path.join(path.dirname(copies[0]), 'agent-' + id + '.jsonl');
    write(copy, [...worker, prompt('08:00'), reply('08:10', 'extra', 11)]);
    for (const cutoff of ['00:30', '07:30']) {
      write(path.join(root, 'chat.jsonl'), [...main, prompt(cutoff)]);
      const details = (await refresh()).projects[0].children[0].children;
      const usage = name => details.find(n => n.label === 'Subagent ' + name).rows.map(r => [r.tokens, r.turns, r.agentMinutes * 60]);
      assert.deepEqual(usage('review'), [[31, 1, 366]]);
      assert.deepEqual(usage(id), [[11, 1, 10]]);
    }
    fs.unlinkSync(copy);
  }
  for (const [level, later] of [['full', false], ['full', true], ['import', false]]) {
    write(path.join(root, 'chat.jsonl'), later ? [...main, prompt('00:30')] : main);
    const csv = [CSV_HEADER, boardRow(key).replace(',full,', ',' + level + ','), ''].join('\n');
    fs.writeFileSync(file, csv);
    const tree = await refresh(), thread = tree.projects[0].children[0], detail = thread.children.find(n => n.label === 'Subagent review');
    assert.deepEqual(detail.rows.map(r => [r.turns, r.tokens, r.agentMinutes * 60, r.cost]), [[1, 31, 366, null]]);
    assert.ok(detail.fromLog);
    for (const node of [thread, tree.home, tree.more[3]]) assert.deepEqual(node.rows.map(r => r.tokens), [100]);
    assert.equal(fs.readFileSync(file, 'utf8'), csv);
    assert.deepEqual(JSON.parse(await runWriter(request)).workers, []);
  }
  // Equal saved prefixes must not let an earlier filename take the original worker's turn.
  const shorter = [{ ...prompt('01:00'), uuid: 'first' }, reply('02:00', 'review', 31)];
  const longer = path.join(path.dirname(copies[0]), 'agent-a.jsonl');
  write(path.join(root, 'chat.jsonl'), main);
  const complete = [...shorter, reply('02:30', 'second', 11)];
  const revision = [...shorter, reply('02:30', 'review', 42)];
  fs.unlinkSync(copies[1]);
  const shared = [prompt('01:00'), reply('01:20', 'shared', 3), prompt('01:21')];
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '4.3,164')].join('\n'));
  for (const [left, right] of [[[], []], [[reply('03:30', 'one', 14)], [reply('03:30', 'two', 31)]],
    [[reply('03:30', 'extra1', 2)], [reply('03:30', 'extra2', 2)]]]) {
    write(longer, [...shared, reply('02:00', 'one', 10), reply('03:30', 'one', 12), ...left]);
    write(copies[0], [...shared, reply('03:00', 'two', 29), ...right]);
    const restored = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(restored.map(w => [w.id, w.tokens, w.turns]).sort(), [['a', 15, 2], ['review', 29, 1]]);
  }
  fs.unlinkSync(longer);
  for (const [last, total] of [[reply('03:00', 'review', 50), 50], [reply('03:00', 'second', 11), 53]]) {
    write(copies[0], [...revision, last]);
    for (const [totals, tokens, minutes] of [['1.2,151', 31, 1], ['1.7,162', 42, 1.5], ['2.2,' + (120 + total), total, 2]]) {
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
      const restored = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]), [['review', tokens, minutes]]);
    }
  }
  const nextReply = [...shorter, reply('03:00', 'second', 11)];
  const undated = { ...shorter[1] };
  delete undated.timestamp;
  write(copies[0], [shorter[0], undated, revision[2], nextReply[2]]);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.7,162')].join('\n'));
  const measured = JSON.parse(await runWriter(request)).workers;
  assert.deepEqual(measured.map(w => [w.tokens, w.agentMinutes]), [[42, 1.5]]);
  const third = path.join(path.dirname(copies[0]), 'agent-z.jsonl');
  const firstTurn = [prompt('00:15'), reply('00:45', 'first', 11)];
  const siblings = copies.map(log => path.join(path.dirname(log), 'agent-a.jsonl'));
  const lateReply = reply('02:00', 'later', 20);
  delete lateReply.timestamp;
  write(copies[0], [prompt('01:00'), { ...reply('02:00', 'later', 5), timestamp: undefined }]);
  write(siblings[0], [prompt('01:00'), reply('01:40', 'other', 11), reply('02:20', 'other', 21)]);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '0.8,131')].join('\n'));
  const pending = JSON.parse(await runWriter(request)).workers;
  assert.deepEqual(pending.map(w => [w.id, w.tokens, w.agentMinutes * 60]), [['a', 11, 40]]);
  const pendingLog = (await refresh()).projects[0].children[0].children.find(n => n.fromLog);
  assert.deepEqual(pendingLog.rows.map(r => [r.tokens, r.agentMinutes]), [[5, 0]]);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '0.8,136')].join('\n'));
  assert.deepEqual(JSON.parse(await runWriter(request)).workers.map(w => w.tokens).sort((a, b) => a - b), [5, 11]);
  for (const [next, other, minutes, seconds] of [['01:50', '01:40', '1.3', 40], ['01:40', '01:50', '1.5', 50]]) {
    write(siblings[0], [prompt('01:00'), reply(other, 'other', 11), reply('02:20', 'other', 22)]);
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', minutes + ',141')].join('\n'));
    write(copies[0], [prompt('01:00'), reply('01:30', 'first', 10), prompt(next), lateReply]);
    const saved = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(saved.map(w => [w.id, w.tokens, w.agentMinutes * 60]).sort(), [['a', 11, seconds], ['review', 10, 30]]);
  }
  const missingTime = reply('02:00', 'first', 20);
  delete missingTime.timestamp;
  write(copies[0], [prompt('01:00'), reply('01:30', 'first', 10), missingTime]);
  for (const tail of [[], [reply('02:10', 'other', 31)]]) {
    write(siblings[0], [prompt('01:00'), reply('01:40', 'other', 11), reply('01:50', 'other', 21), ...tail]);
    for (const [totals, first, second] of [['1.5,151', 10, 21], ['1.3,151', 20, 11]]) {
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
      const saved = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(saved.map(w => [w.id, w.tokens]).sort(), [['a', second], ['review', first]]);
    }
  }
  const undatedOther = reply('02:10', 'other', 22);
  delete undatedOther.timestamp;
  write(copies[0], [prompt('01:00'), reply('01:30', 'first', 10), missingTime, reply('02:20', 'first', 30)]);
  write(siblings[0], [prompt('01:00'), reply('01:40', 'other', 11), undatedOther, reply('02:30', 'other', 33)]);
  for (const [first, second] of [[10, 11], [10, 22], [20, 11], [20, 22]]) {
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.3,' + (120 + first + second))].join('\n'));
    const saved = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(saved.map(w => [w.id, w.tokens]).sort(), [['a', second], ['review', first]]);
  }
  // A small clock correction cannot put a longer prefix back after a shorter one.
  write(siblings[0], [prompt('01:00'), reply('01:40', 'other', 11), reply('02:10', 'other', 31)]);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.3,141')].join('\n'));
  for (const at of ['02:29.900', '02:30', '02:30.100']) {
    write(copies[0], [prompt('01:00'), reply('01:30', 'first', 10), reply('02:30', 'first', 20), reply(at, 'first', 30)]);
    const saved = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(saved.map(w => [w.id, w.tokens, w.agentMinutes * 60]).sort(), [['a', 11, 40], ['review', 10, 30]]);
  }
  // A later update can make the first turn and another worker add up to the whole save.
  write(siblings[0], [prompt('01:00'), reply('02:00', 'other', 9), reply('02:30', 'other', 19)]);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '2.2,144')].join('\n'));
  const tool = { ...prompt('02:10'), message: { content: [{ type: 'tool_result' }] } };
  for (const update of [[], [reply('03:00', 'second', 29)], [reply('03:00', 'next', 29)],
    [{ ...tool, timestamp: prompt('03:00').timestamp }]]) {
    write(copies[0], [prompt('00:15'), reply('00:45', 'first', 5), prompt('01:00'), reply('01:30', 'second', 10), ...update]);
    const saved = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(saved.map(w => [w.id, w.tokens, w.turns, w.agentMinutes]).sort(), [['a', 9, 1, 1], ['review', 15, 2, 1]]);
  }
  write(copies[0], [...main, ...revision, prompt('03:00'),
    { type: 'assistant', uuid: 'local-error', timestamp: prompt('03:01').timestamp, message: { model: '<synthetic>' } }]);
  write(siblings[0], [prompt('01:00'), reply('02:00', 'other', 17), reply('02:45', 'other', 28)]);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '2.2,168')].join('\n'));
  const earlier = JSON.parse(await runWriter(request)).workers;
  assert.deepEqual(earlier.map(w => [w.id, w.tokens]).sort(), [['a', 17], ['review', 31]]);
  for (const [first, second] of [[siblings[0], copies[0]], [copies[0], siblings[0]]]) {
    write(first, revision);
    write(second, [prompt('01:00'), reply('02:00', 'other', 17), reply('02:30', 'other', 29)]);
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '2.7,179')].join('\n'));
    const tied = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(tied.map(w => [w.tokens, w.agentMinutes]).sort(), [[17, 1], [42, 1.5]]);
  }
  fs.unlinkSync(siblings[0]);
  for (const logs of [[copies[0], siblings[0], third], [third, copies[0], siblings[0]]]) {
    for (const [i, log] of logs.entries()) {
      const id = 'parallel' + i, tokens = 10 * (i + 1);
      write(log, [prompt('01:00'), reply('02:00', id, tokens), reply('02:30', id, tokens + 2 ** i)]);
    }
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '3.7,181')].join('\n'));
    for (const name of ['', '0', 'zz']) {
      const fourth = path.join(path.dirname(third), 'agent-' + name + '.jsonl');
      if (name) write(fourth, [prompt('01:00'), reply('02:30', 'new', 7)]);
      const tied = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(tied.map(w => [w.tokens, w.agentMinutes]).sort(), [[11, 1.5], [20, 1], [30, 1]]);
      if (name) fs.unlinkSync(fourth);
    }
  }
  write(third, [prompt('01:00'), reply('02:00', 'third', 7)]);
  write(siblings[0], [prompt('01:00'), reply('02:00', 'other', 11)]);
  write(copies[0], [...firstTurn, prompt('01:00'), reply('02:00', 'extra', 5)]);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.7,138')].join('\n'));
  const simultaneous = JSON.parse(await runWriter(request)).workers;
  assert.deepEqual(simultaneous.map(w => [w.id, w.tokens]).sort(), [['review', 11], ['z', 7]]);
  fs.unlinkSync(third);
  fs.unlinkSync(siblings[0]);
  for (const [i, j] of [[0, 1], [1, 0]]) {
    const result = time => ({ ...tool, timestamp: prompt(time).timestamp });
    const early = [prompt('01:00'), reply('01:30', 'first', 10)];
    write(copies[i], early);
    write(copies[j], [...early, result('02:00')]);
    write(siblings[i], [prompt('03:00'), reply('03:30', 'other', 9), result('04:00')]);
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.7,139')].join('\n'));
    const timed = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(timed.map(w => [w.id, w.tokens, w.agentMinutes]).sort(), [['a', 9, 0.5], ['review', 10, 1]]);
    fs.unlinkSync(siblings[i]);
    const final = reply('03:00', 'review', 50);
    write(copies[i], shorter);
    write(copies[j], revision);
    const prefix = workerLog(copies, 'review', { timeline: [] });
    for (const tail of [[revision[2], final], [shorter[1], revision[2], final]]) {
      write(copies[j], tail);
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.7,162')].join('\n'));
      const restored = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]), [['review', 42, 1.5]]);
    }
    assert.equal(prefix.revisions.length, 1);
    assert.equal(prefix.revisions[0].tokens, 31);
    assert.equal(prefix.revisions[0].until, Date.parse(shorter[1].timestamp));
    write(copies[i], [...shorter, final]);
    write(copies[j], [...shorter, reply('02:00', 'review', 42), final]);
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.2,162')].join('\n'));
    const middle = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(middle.map(w => [w.tokens, w.agentMinutes]), [[42, 1]]);
    const other = [prompt('01:00'), reply('02:00', 'other', 17)];
    for (const log of [[...revision, final], [shorter[0], revision[2], final]]) {
      write(copies[i], log);
      write(copies[j], shorter);
      write(siblings[i], [...other, reply('02:45', 'other', 29)]);
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '2.7,179')].join('\n'));
      const restored = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]).sort(), [['a', 17, 1], ['review', 42, 1.5]]);
    }
    write(copies[i], shorter);
    for (const [updated, at] of [['02:30', '02:15'], ['02:30', '02:30'], ['02:30', '02:45'], ['02:00', '02:45']]) {
      write(copies[j], [shorter[0], reply(updated, 'review', 42)]);
      write(siblings[i], [...other, reply(at, 'other', 28)]);
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '2.2,168')].join('\n'));
      const restored = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]).sort(), [['a', 17, 1], ['review', 31, 1]]);
    }
    const tail = id => [prompt('03:00'), reply('04:00', id, 5)];
    write(copies[i], [...shorter, ...tail('review2')]);
    write(copies[j], [...revision, ...tail('review2')]);
    write(siblings[i], [...other, reply('02:30', 'other', 28), ...tail('other2')]);
    write(siblings[j], [...other, ...tail('other2')]);
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '4.2,178')].join('\n'));
    const pair = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(pair.map(w => [w.id, w.tokens, w.agentMinutes]).sort(), [['a', 22, 2], ['review', 36, 2]]);
    write(copies[i], shorter);
    write(copies[j], revision);
    for (const [older, newer] of [[j, i], [i, j]]) {
      write(siblings[older], other);
      write(siblings[newer], [...other, reply('02:30', 'other', 28)]);
      for (const [totals, a, b, minutes] of [['2.2,168', 31, 17, 1], ['3.2,190', 42, 28, 1.5]]) {
        fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
        const restored = JSON.parse(await runWriter(request)).workers;
        assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]).sort(), [['a', b, minutes], ['review', a, minutes]]);
      }
    }
    // The old worktree has only the other worker's prompt. Its full log is display-only.
    write(siblings[i], other.slice(0, 1));
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.2,151')].join('\n'));
    const nodes = (await refresh()).projects[0].children[0].children;
    assert.deepEqual(nodes.find(n => n.fromLog)?.rows.map(r => [r.tokens, r.agentMinutes]), [[28, 1.5]]);
    assert.deepEqual(JSON.parse(await runWriter(request)).workers.map(w => [w.id, w.tokens]), [['review', 31]]);
    // Choosing an older save must not split an unrelated later turn between two workers.
    write(siblings[j], [...other, reply('02:30', 'extra', 11)]);
    write(third, other);
    const later = (await refresh()).projects[0].children[0].children.filter(n => n.fromLog);
    assert.deepEqual(later.map(n => [n.label, n.rows[0].tokens, n.rows[0].agentMinutes]), [['Subagent a', 28, 1.5]]);
    fs.unlinkSync(third);
    for (const copy of siblings) fs.unlinkSync(copy);
  }
  for (const [left, right] of [[shorter, revision], [revision, shorter]]) {
    write(copies[0], [...firstTurn, ...left]);
    write(copies[1], [...firstTurn, ...right]);
    for (const [totals, tokens, minutes] of [['1.7,162', 42, 1.5], ['2.2,173', 53, 2]]) {
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
      const restored = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(restored.map(w => [w.id, w.tokens, w.turns, w.agentMinutes]), [['review', tokens, 2, minutes]]);
    }
  }
  for (const [totals, tokens, minutes, name] of [
    ['1.2,151', 31, 1, 'review'], ['1.7,162', 42, 1.5, 'a'], ['2.2,170', 50, 2, 'z'],
  ]) {
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
    for (const copy of copies) write(copy, shorter);
    write(longer, revision);
    write(third, [...revision, reply('03:00', 'review', 50)]);
    const read = async () => JSON.parse(await runWriter(request)).workers.map(w => [w.id, w.tokens, w.agentMinutes]);
    assert.deepEqual(await read(), [[name, tokens, minutes]]);
    fs.unlinkSync(third);
    fs.unlinkSync(longer);
    if (tokens !== 50) {
      write(copies[1], revision);
      assert.deepEqual(await read(), [['review', tokens, minutes]]);
    }
  }
  const incomplete = [...shorter, reply('02:30', 'second', 11)];
  delete incomplete[2].message.usage;
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.2,151')].join('\n'));
  for (const [log, fragment, name] of [
    [shorter, revision, 'review'], [revision, shorter, 'a'], [shorter, incomplete, 'review'],
    [shorter, complete, 'review'], [complete, shorter, 'a'],
  ]) {
    for (const copy of copies) write(copy, log);
    write(longer, fragment);
    const restored = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]), [[name, 31, 1]]);
    const nodes = (await refresh()).projects[0].children[0].children;
    const saved = nodes.find(n => n.label === 'Subagent ' + name);
    assert.deepEqual(saved.rows.map(r => [r.tokens, r.agentMinutes]), [[31, 1]]);
    const other = nodes.filter(n => n !== saved).flatMap(n => n.rows.map(r => [r.tokens, r.agentMinutes]));
    assert.deepEqual(other, fragment === incomplete ? [[null, 0.5]] : [log, fragment].includes(complete) ? [[11, 0.5]] : []);
  }
  for (const [log, fragment, tokens, minutes, saved, owner = 'review'] of [
    [shorter, [reply('22:00', 'review', 36), reply('42:00', 'review', 42)], 42, 41, '41.2,162'],
    [shorter, [reply('32:00', 'review', 36), reply('32:01', 'review', 42)], 42, 1861 / 60, '31.2,162'],
    [shorter, [reply('32:01', 'review', 42)], 42, 1, '1.2,162'],
    [shorter, [reply('42:00', 'review', 42)], 42, 1, '1.2,162'],
    [nextReply, revision, 53, 2, '2.2,173'],
    [revision, nextReply, 53, 2, '2.2,173', 'a'],
    [nextReply, revision.slice(2), 53, 2, '2.2,173'],
    [shorter, revision.slice(2), 42, 1.5, '1.7,162'],
    [revision, shorter, 42, 1.5, '1.7,162'],
    [shorter, revision, 42, 1.5, '1.7,162', 'a'],
    [[...shorter, reply('02:00', 'review', 42)], shorter, 42, 1, '1.2,162'],
    [complete, shorter.slice(1), 42, 1.5, '1.7,162'],
    [complete, shorter, 42, 1.5, '1.7,162'],
    [[reply('00:20', 'old', 5), ...complete], shorter, 47, 1.5, '1.7,167'],
    [[...main, ...shorter], [...main, shorter[1]], 31, 1, '1.2,151'],
    [shorter, shorter.slice(1), 31, 1, '1.2,151'],
  ]) {
    write(longer, fragment);
    for (const copy of copies) write(copy, log);
    for (const totals of ['5.0,100', saved]) {
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
      const details = (await refresh()).projects[0].children[0].children;
      assert.deepEqual(details.filter(n => n.rows.length).map(n => [n.label, n.rows[0].tokens]), [['Subagent ' + owner, tokens]]);
      const restored = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(restored.map(w => [w.id, w.tokens, w.turns, w.agentMinutes]), totals === saved ? [[owner, tokens, 1, minutes]] : []);
    }
  }
  for (const prefix of [shorter, shorter.slice(1)]) for (const cutoff of ['04:00', '09:00']) {
    write(longer, [...prefix, prompt('07:00'), reply('08:00', 'extra', 11)]);
    write(path.join(root, 'chat.jsonl'), [...main, prompt(cutoff)]);
    const details = (await refresh()).projects[0].children[0].children;
    assert.deepEqual(details.find(n => n.label === 'Subagent a').rows.map(r => r.tokens), [11]);
    assert.deepEqual(JSON.parse(await runWriter(request)).workers.map(w => [w.id, w.tokens, w.turns, w.agentMinutes]), [['review', 31, 1, 1]]);
  }
  write(longer, [...main, shorter[1], tool]);
  const tail = (await refresh()).projects[0].children[0].children.find(n => n.label === 'Subagent a');
  assert.deepEqual(tail.rows.map(r => [r.tokens, r.agentMinutes * 60]), [[0, 10]]);
  write(path.join(root, 'chat.jsonl'), [...main, prompt('04:00')]);
  for (const log of copies) write(log, [...main, ...shorter]);
  write(longer, [...main, shorter[1], prompt('05:00'), reply('05:10', 'own', 11)]);
  const later = (await refresh()).projects[0].children[0].children.find(n => n.label === 'Subagent a');
  assert.deepEqual(later.rows.map(r => [r.tokens, r.turns, r.agentMinutes * 60]), [[11, 1, 10]]);
  fs.unlinkSync(longer);
  write(path.join(root, 'chat.jsonl'), [...main, prompt('09:00')]);
  fs.unlinkSync(copies[1]);
  const fork = path.join(path.dirname(copies[0]), 'agent-z.jsonl');
  for (const [owner, child, id] of [[copies[0], fork, 'review'], [fork, copies[0], 'z']]) {
    const meta = child.replace('.jsonl', '.meta.json');
    fs.writeFileSync(meta, JSON.stringify({ parentAgentId: id }));
    const final = reply('03:00', 'review', 50);
    const newest = [shorter[0], final], middle = [shorter[0], revision[2]];
    for (const [original, first, second] of [[shorter, [...revision, final]], [[...shorter, final], middle],
      [shorter, middle, newest], [newest, middle, shorter]]) {
      write(owner, original);
      write(child, first);
      if (second) {
        write(longer, second);
        fs.writeFileSync(longer.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: id }));
      }
      for (const [totals, tokens, minutes] of [['1.2,151', 31, 1], ['1.7,162', 42, 1.5], ['2.2,170', 50, 2]]) {
        fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
        const restored = JSON.parse(await runWriter(request)).workers;
        assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]), [[id, tokens, minutes]]);
      }
    }
    fs.unlinkSync(longer);
    fs.unlinkSync(longer.replace('.jsonl', '.meta.json'));
    for (const time of ['02:45', '03:00', '03:30']) {
      write(longer, [prompt('01:00'), reply('01:30', 'separate', 8), reply(time, 'separate', 18)]);
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '2.2,170')].join('\n'));
      const restored = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]).sort(), [['a', 8, 0.5], [id, 42, 1.5]], time);
    }
    write(owner, [prompt('01:00'), reply('01:30', 'shared', 10)]);
    write(child, [prompt('01:00'), reply('03:00', 'shared', 29)]);
    write(longer, [prompt('01:00'), reply('02:00', 'x', 9), reply('02:30', 'x', 19)]);
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.7,139')].join('\n'));
    const restored = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]).sort(), [['a', 9, 1], [id, 10, 0.5]]);
    // The child's stale copy plus a later update can also fit both totals.
    const early = [prompt('01:00'), reply('01:30', 'shared', 10)];
    write(child, early);
    write(longer, [prompt('03:00'), reply('03:30', 'x', 9), reply('04:00', 'x', 19)]);
    for (const [tail, totals, tokens, minutes] of [[[], '1.7,149', 20, 1], [[reply('02:30', 'next', 5)], '2.2,154', 25, 1.5]]) {
      write(owner, [...early, reply('02:00', 'shared', 20), ...tail]);
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
      const later = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(later.map(w => [w.id, w.tokens, w.agentMinutes]).sort(), [['a', 9, 0.5], [id, tokens, minutes]]);
    }
    fs.unlinkSync(longer);
    fs.unlinkSync(meta);
    fs.unlinkSync(path.join(dir, 'board-threads.json'));
  }
  // The saved worker may grow longer than a copy after the save. It keeps its original reply.
  write(copies[0], worker);
  write(copies[1], [...worker, prompt('10:00'), reply('10:10', 'late', 7), prompt('11:00'), reply('11:10', 'later', 9)]);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '6.3,151')].join('\n'));
  write(fork, [...worker, prompt('08:00'), reply('08:10', 'extra', 11)]);
  const updated = (await refresh()).projects[0].children[0].children;
  assert.deepEqual(updated.find(n => n.label === 'Subagent z').rows.map(r => r.tokens), [11]);
  assert.deepEqual(updated.find(n => n.label === 'Subagent review').rows.map(r => r.tokens), [31]);
  // A fork can carry a newer version of the shared reply even without parent metadata.
  for (const copy of copies) write(copy, shorter);
  write(fork, [...revision, prompt('03:00'), reply('04:00', 'child', 11)]);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.2,151')].join('\n'));
  for (const cutoff of [[], [prompt('02:45')]]) {
    write(path.join(root, 'chat.jsonl'), [...main, ...cutoff]);
    const restored = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]), [['review', 31, 1]]);
    const nodes = (await refresh()).projects[0].children[0].children;
    assert.deepEqual(nodes.find(n => n.label === 'Subagent z').rows.map(r => [r.tokens, r.agentMinutes]), [[11, 1]]);
  }
  write(copies[0], worker);
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '6.3,151')].join('\n'));
  write(path.join(root, 'chat.jsonl'), [...main, prompt('09:00')]);
  // The child also inherits its parent's work after the save.
  const parent = [...worker, prompt('10:00'), reply('11:00', 'late', 20)];
  write(copies[1], parent);
  write(fork, [...parent, prompt('12:00'), reply('13:00', 'child', 11)]);
  write(fork.replace('.jsonl', '.meta.json'), [{ parentAgentId: 'review' }]);
  const saved = (await refresh()).projects[0].children[0].children[0];
  assert.deepEqual(saved.rows.map(r => r.tokens), [31]);
  assert.deepEqual(saved.children[0].rows.map(r => [r.turns, r.tokens, r.agentMinutes]), [[1, 11, 1]]);
  for (const [at, totals, tokens, minutes, log = shorter] of [
    ['02:30', '1.2,151', 31, 1, shorter.slice(1)], ['02:30', '1.7,162', 42, 1.5, shorter.slice(1)],
    ['02:30', '1.2,151', 31, 1], ['02:30', '1.7,162', 42, 1.5],
    ['02:00', '1.2,151', 31, 1], ['02:00', '1.2,162', 42, 1],
  ]) {
    for (const copy of copies) write(copy, log);
    write(fork, [...shorter, reply(at, 'review', 42), prompt('03:00'), reply('04:00', 'child', 11)]);
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
    for (const cutoff of [[], [prompt('02:45')]]) {
      write(path.join(root, 'chat.jsonl'), [...main, ...cutoff]);
      const restored = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]), [['review', tokens, minutes]]);
      const owner = (await refresh()).projects[0].children[0].children[0];
      assert.deepEqual(owner.children[0].rows.map(r => [r.tokens, r.agentMinutes]), [[11, 1]]);
    }
  }
  write(path.join(root, 'chat.jsonl'), main);
  for (const prefix of [[], main]) {
    for (const copy of copies) write(copy, [...prefix, shorter[1]]);
    write(fork, [...main, ...shorter, prompt('03:00'), reply('04:00', 'child', 11)]);
    for (const totals of ['5.0,100', '2.2,162']) {
      fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', totals)].join('\n'));
      const owner = (await refresh()).projects[0].children[0].children[0];
      assert.deepEqual([owner, owner.children[0]].map(n => [n.rows[0].tokens, n.rows[0].agentMinutes]), [[31, 1], [11, 1]]);
      const saved = JSON.parse(await runWriter(request)).workers;
      assert.deepEqual(saved.map(w => w.tokens).sort(), totals === '5.0,100' ? [] : [11, 31]);
    }
  }
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '31.2,162')].join('\n'));
  for (const second of [0, 1]) {
    const last = reply('32:0' + second, 'final', 11);
    for (const copy of copies) write(copy, [...shorter, last]);
    write(fork, [...shorter, { ...tool, timestamp: prompt('22:00').timestamp }, last]);
    const saved = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(saved.map(w => [w.id, w.tokens, w.agentMinutes]), [['review', 42, (1860 + second) / 60]]);
  }
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '30.2,162')].join('\n'));
  for (const second of [0, 1]) {
    const first = prompt('02:00'), last = reply('32:0' + second, 'shared', 31);
    for (const copy of copies) write(copy, [first, last]);
    write(fork, [first, reply('12:00', 'middle', 11), last]);
    const restored = JSON.parse(await runWriter(request)).workers;
    assert.deepEqual(restored.map(w => [w.id, w.tokens, w.agentMinutes]), [['review', 31, (1800 + second) / 60], ['z', 11, 0]]);
  }
  fs.unlinkSync(fork);
  for (const log of copies) fs.unlinkSync(log);
  const missing = (await refresh()).projects[0].children[0].children[0];
  assert.equal(missing.rows.length, 0);
  assert.equal(missing.children[0].rows.length, 0);
});

test('a live save keeps historical worker details separate from new work', async t => {
  const dir = tempDir(t), projects = path.join(dir, 'projects'), file = path.join(dir, 'shop.csv');
  const key = 'chat-1', request = { file, key, legacyKey: key, projects, read: true, claimLegacy: true, project: 'shop' };
  const sub = path.join(projects, 'shop', 'chat', 'subagents'), transcript = path.join(projects, 'shop', 'chat.jsonl');
  fs.mkdirSync(sub, { recursive: true });
  const turn = (id, from, to, tokens) => [
    { type: 'user', timestamp: '2026-10-01T10:' + from + ':00Z' },
    { type: 'assistant', timestamp: '2026-10-01T10:' + to + ':00Z', message: { id, model: 'test', usage: { input_tokens: tokens } } },
  ].map(r => JSON.stringify(r)).join('\n');
  const old = path.join(sub, 'agent-old.jsonl');
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key)].join('\n'));
  fs.writeFileSync(transcript, turn('main', '00', '03', 120));
  const second = '\n' + turn('second', '02', '03', 11);
  fs.writeFileSync(old, turn('prior', '01', '02', 31) + second);
  await runWriter({ indexThreads: true, dir, projects });
  fs.unlinkSync(old);
  const workers = JSON.parse(await runWriter(request)).workers;
  assert.deepEqual(workers, []);
  fs.appendFileSync(transcript, '\n' + turn('next', '04', '05', 33));
  fs.writeFileSync(path.join(sub, 'agent-running.jsonl'), [turn('prior', '01', '02', 31), turn('new', '05', '06', 11)].join('\n'));
  await runWriter({ file, key, projects, transcript, header: CSV_HEADER, workers, row: boardRow(key).replace(',1,5.0,100,', ',2,6.0,133,') });
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8')).chat.agents;
  assert.ok(read().every(w => !w.logUsage));
  fs.writeFileSync(old, turn('prior', '01', '02', 31) + second);
  await runWriter({ indexThreads: true, dir, projects });
  assert.deepEqual(read().filter(w => w.logUsage).map(w => [w.id, w.logUsage.tokens]), [['old', 42]]);
  assert.deepEqual(JSON.parse(await runWriter(request)).workers, []);
  const open = fs.openSync;
  const blocked = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === old) throw new Error('unreadable worker');
    return open(file, ...args);
  });
  await require('../hooks/band/threads').indexThreads(dir, projects);
  blocked.mock.restore();
  assert.ok(read().every(w => !w.logUsage));
  await runWriter({ indexThreads: true, dir, projects });
  assert.deepEqual(read().filter(w => w.logUsage).map(w => [w.id, w.logUsage.tokens]), [['old', 42]]);
  const child = { id: 'running', started: '2026-10-01 10:05', turns: 1, tokens: 11, agentMinutes: 1 };
  for (const completed of [false, true]) {
    if (completed) {
      fs.writeFileSync(path.join(sub, 'agent-running.meta.json'), JSON.stringify({ parentAgentId: 'old' }));
      await runWriter({ file, key, projects, transcript, header: CSV_HEADER, workers: [child], agentId: child.id,
        row: boardRow(key).replace(',1,5.0,100,', ',2,7.0,144,') });
    }
    fs.unlinkSync(old);
    await runWriter({ indexThreads: true, dir, projects });
    assert.ok(read().every(w => !w.logUsage));
    fs.writeFileSync(old, turn('prior', '01', '02', 31).split('\n')[0]);
    await runWriter({ indexThreads: true, dir, projects });
    assert.ok(read().every(w => !w.logUsage));
    const prefix = turn('main', '00', '03', 120) + '\n';
    fs.writeFileSync(old, prefix + turn('prior', '01', '02', 31).split('\n')[0]);
    await runWriter({ indexThreads: true, dir, projects });
    assert.ok(read().every(w => !w.logUsage));
    fs.writeFileSync(old, prefix + turn('prior', '01', '02', 31));
    await runWriter({ indexThreads: true, dir, projects });
    assert.deepEqual(read().filter(w => w.logUsage).map(w => [w.id, w.logUsage.tokens]), [['old', 31]]);
    fs.appendFileSync(old, second);
    await runWriter({ indexThreads: true, dir, projects });
    assert.deepEqual(read().filter(w => w.logUsage).map(w => [w.id, w.logUsage.turns, w.logUsage.tokens]), [['old', 2, 42]]);
    assert.deepEqual(JSON.parse(await runWriter(request)).workers, completed ? [child] : []);
  }
  fs.unlinkSync(path.join(sub, 'agent-running.jsonl'));
  await runWriter({ indexThreads: true, dir, projects });
  assert.deepEqual(read().filter(w => w.logUsage).map(w => [w.id, w.logUsage.tokens]), [['old', 42]]);
  fs.writeFileSync(old, turn('prior', '01', '02', 31).split('\n')[0]);
  await runWriter({ indexThreads: true, dir, projects });
  assert.ok(read().every(w => !w.logUsage));
  assert.deepEqual(JSON.parse(await runWriter(request)).workers, [child]);
});

test('resume counts each main reply once before estimating older worker usage', async t => {
  const dir = tempDir(t), projects = path.join(dir, 'projects'), file = path.join(dir, 'shop.csv');
  const key = 'chat-1', request = { file, key, legacyKey: key, projects, read: true, claimLegacy: true, project: 'shop' };
  const log = (id, tokens) => [
    { type: 'user', timestamp: '2026-10-01T10:00:00Z' },
    { type: 'assistant', timestamp: '2026-10-01T10:01:00Z', message: { id, model: 'test', usage: { input_tokens: tokens } } },
  ].map(r => JSON.stringify(r)).join('\n');
  const command = JSON.stringify({ type: 'user', timestamp: '2026-10-01T09:59:00Z', message: { content: '<command-name>/ponytail</command-name>' } });
  for (const project of ['shop', 'tree']) {
    const root = path.join(projects, project);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'chat.jsonl'), command + '\n' + log('main', 100));
  }
  const sub = path.join(projects, 'shop', 'chat', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-one.jsonl'), log('work', 31));
  fs.writeFileSync(path.join(sub, 'agent-failed.jsonl'), log('failed', 0).replace('"test"', '"<synthetic>"').replaceAll('T10:', 'T11:'));
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '1.0,100')].join('\n'));
  const resumed = JSON.parse(await runWriter(request));
  assert.deepEqual(resumed.workers, []);
  const failed = path.join(sub, 'agent-failed.jsonl'), original = fs.readFileSync(failed, 'utf8');
  for (const [seconds, expected] of [['02.999', ['failed']], ['03.000', []], ['03.001', []]]) {
    fs.writeFileSync(failed, original.replace('11:01:00Z', '11:00:' + seconds + 'Z'));
    assert.deepEqual(JSON.parse(await runWriter(request)).workers.map(w => w.id), expected);
  }
  fs.writeFileSync(failed, original);
  for (const minute of ['32', '02']) {
    const tool = { type: 'user', timestamp: '2026-10-01T10:' + minute + ':00Z', message: { content: [{ type: 'tool_result' }] } };
    for (const project of ['shop', 'tree']) {
      fs.writeFileSync(path.join(projects, project, 'chat.jsonl'), log('main', 100).split('\n')[1] + '\n' + JSON.stringify(tool));
    }
    assert.deepEqual(JSON.parse(await runWriter(request)).workers.map(w => w.id), minute === '32' ? ['failed'] : []);
  }
  await runWriter({ file, key, projects, header: CSV_HEADER, row: boardRow(key).replace(',1,5.0,', ',2,5.0,'), workers: resumed.workers });
  await runWriter({ indexThreads: true, dir, projects });
  assert.deepEqual(JSON.parse(await runWriter(request)).workers, []);
  fs.unlinkSync(path.join(sub, 'agent-failed.jsonl'));
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '2.0,131')].join('\n'));
  assert.equal(JSON.parse(await runWriter(request)).workers[0].tokens, 31);
  fs.writeFileSync(path.join(projects, 'shop', 'chat.jsonl'), [log('main', 100), log('main', 100)].join('\n'));
  fs.unlinkSync(path.join(projects, 'tree', 'chat.jsonl'));
  assert.equal(JSON.parse(await runWriter(request)).workers[0].tokens, 31);
  fs.copyFileSync(path.join(projects, 'shop', 'chat.jsonl'), path.join(projects, 'tree', 'chat.jsonl'));
  assert.equal(JSON.parse(await runWriter(request)).workers[0].tokens, 31);
  fs.writeFileSync(path.join(projects, 'tree', 'chat.jsonl'), log('later', 80).replaceAll('T10:', 'T11:'));
  assert.equal(JSON.parse(await runWriter(request)).workers[0].tokens, 31);
  const later = log('other', 11).replaceAll('T10:', 'T11:');
  fs.writeFileSync(path.join(sub, 'agent-a.jsonl'), later);
  fs.unlinkSync(path.join(dir, 'board-threads.json'));
  assert.deepEqual(JSON.parse(await runWriter(request)).workers.map(w => [w.id, w.tokens]), [['one', 31]]);
  fs.writeFileSync(path.join(projects, 'tree', 'chat.jsonl'), later.split('\n')[0]);
  assert.deepEqual(JSON.parse(await runWriter(request)).workers.map(w => [w.id, w.tokens]), [['one', 31]]);
  fs.unlinkSync(path.join(sub, 'agent-a.jsonl'));
  fs.appendFileSync(path.join(sub, 'agent-one.jsonl'), '\n' + later);
  fs.writeFileSync(path.join(projects, 'shop', 'chat.jsonl'), log('main', 100).split('\n')[1]);
  fs.writeFileSync(path.join(sub, 'agent-copy.jsonl'), log('main', 100));
  const { workers } = JSON.parse(await runWriter(request));
  assert.deepEqual(workers.map(w => [w.tokens, w.agentMinutes]), [[31, 1]]);
  await runWriter({ file, key, projects, header: CSV_HEADER, row: boardRow(key).replace(',1,5.0,100,', ',2,3.0,211,'), workers });
  await runWriter({ indexThreads: true, dir, projects });
  assert.equal(JSON.parse(await runWriter(request)).workers[0].tokens, 31);
});

test('resume matches the remaining tokens and time before a late worker in either file order', async t => {
  const dir = tempDir(t), projects = path.join(dir, 'projects'), folder = path.join(projects, 'shop');
  const sub = path.join(folder, 'chat', 'subagents'), file = path.join(dir, 'shop.csv'), key = 'chat-1';
  fs.mkdirSync(sub, { recursive: true });
  const log = (id, start, end, tokens) => [
    { type: 'user', timestamp: '2026-10-01T10:' + start + 'Z' },
    { type: 'assistant', timestamp: '2026-10-01T10:' + end + 'Z', message: { id, model: 'test', usage: { input_tokens: tokens } } },
  ].map(r => JSON.stringify(r)).join('\n');
  fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('5.0,100', '4.0,131')].join('\n'));
  fs.writeFileSync(path.join(folder, 'chat.jsonl'), log('main', '00:00', '03:00', 100));
  const restore = async () => JSON.parse(await runWriter({ file, key, legacyKey: key, projects, read: true, claimLegacy: true, project: 'shop' })).workers;
  for (const [saved, late] of [['a', 'z'], ['z', 'a']]) {
    fs.writeFileSync(path.join(sub, 'agent-' + saved + '.jsonl'), log('work', '01:00', '02:00', 31));
    fs.writeFileSync(path.join(sub, 'agent-' + late + '.jsonl'), log('late', '02:30', '03:30', 11));
    assert.deepEqual((await restore()).map(w => [w.id, w.tokens]), [[saved, 31]]);
    fs.writeFileSync(path.join(sub, 'agent-' + late + '.jsonl'), log('late', '02:50', '03:10', 31));
    assert.deepEqual((await restore()).map(w => [w.id, w.agentMinutes]), [[saved, 1]]);
    fs.writeFileSync(path.join(sub, 'agent-' + late + '.jsonl'), log('late', '02:30', '03:30', 31));
    assert.deepEqual((await restore()).map(w => w.id), [saved]);
  }
  const first = path.join(sub, 'agent-z.jsonl'), second = path.join(sub, 'agent-y.jsonl');
  fs.unlinkSync(path.join(sub, 'agent-a.jsonl'));
  fs.writeFileSync(second, log('failed', '02:00', '02:02', 0).replace('"test"', '"<synthetic>"'));
  assert.deepEqual((await restore()).map(w => w.id).sort(), ['y', 'z']);
  fs.writeFileSync(path.join(sub, 'agent-a.jsonl'), log('late', '02:30', '03:30', 31));
  fs.writeFileSync(first, log('first', '01:00', '01:30', 11));
  fs.writeFileSync(second, log('second', '01:30', '02:00', 20));
  const pair = (await restore()).map(w => [w.id, w.tokens]).sort();
  fs.unlinkSync(second);
  fs.unlinkSync(path.join(sub, 'agent-a.jsonl'));
  fs.writeFileSync(first, [log('work', '01:00', '02:00', 31), log('late', '02:30', '03:30', 11)].join('\n'));
  const workers = await restore();
  assert.deepEqual({ pair, continued: workers.map(w => [w.id, w.turns, w.tokens, w.agentMinutes]) },
    { pair: [['y', 20], ['z', 11]], continued: [['z', 1, 31, 1]] });
  await runWriter({ file, key, projects, header: CSV_HEADER, row: boardRow(key).replace(',1,5.0,100,', ',2,5.0,231,'), workers });
  await runWriter({ indexThreads: true, dir, projects });
  assert.deepEqual((await restore()).map(w => [w.id, w.tokens]), [['z', 31]]);
});

test('restore reuses cached session counters when transcripts and receipts are unchanged, and rescans when they change', async t => {
  const { indexThreads } = require('../hooks/band/threads');
  const dir = tempDir(t), projects = path.join(dir, 'projects'), folder = path.join(projects, 'shop');
  const sub = path.join(folder, 'chat', 'subagents'), key = 'chat-1';
  fs.mkdirSync(sub, { recursive: true });
  const log = (id, start, end, tokens) => [
    { type: 'user', timestamp: '2026-10-01T10:' + start + 'Z' },
    { type: 'assistant', timestamp: '2026-10-01T10:' + end + 'Z', message: { id, model: 'test', usage: { input_tokens: tokens } } },
  ].map(r => JSON.stringify(r)).join('\n');
  const main = path.join(folder, 'chat.jsonl');
  const workerA = path.join(sub, 'agent-a.jsonl');
  fs.writeFileSync(main, log('main', '00:00', '03:00', 100));
  fs.writeFileSync(workerA, log('work', '01:00', '02:00', 31));
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(main, old, old);
  fs.utimesSync(workerA, old, old);
  fs.writeFileSync(path.join(dir, 'shop.csv'), [CSV_HEADER, boardRow(key).replace('5.0,100', '4.0,131')].join('\n'));
  await indexThreads(dir, projects);

  // With unchanged logs and a fresh board-threads.json, restore must not open any transcript file.
  const open = fs.openSync;
  let opened = 0;
  const spy = t.mock.method(fs, 'openSync', (target, ...args) => {
    if (typeof target === 'string' && target.startsWith(projects)) opened++;
    return open(target, ...args);
  });
  const cached = await indexThreads(dir, projects, { key, restore: true });
  spy.mock.restore();
  assert.equal(opened, 0);
  assert.deepEqual(cached.agents.map(w => [w.id, w.tokens]), [['a', 31]]);

  // Adding a second worker log invalidates the cached stamp and triggers a rescan.
  const workerB = path.join(sub, 'agent-b.jsonl');
  fs.writeFileSync(workerB, log('extra', '02:00', '02:30', 10));
  const refreshed = await indexThreads(dir, projects, { key, restore: true });
  assert.deepEqual(refreshed.agents.map(w => w.id).sort(), ['a', 'b']);
  assert.equal(refreshed.agents.find(w => w.id === 'b').logUsage?.tokens, 10);

  // Deleting that worker log invalidates the stamp again and clears its log usage.
  fs.unlinkSync(workerB);
  const afterDelete = await indexThreads(dir, projects, { key, restore: true });
  assert.equal(afterDelete.agents.find(w => w.id === 'b').logUsage, null);
  assert.equal(afterDelete.agents.find(w => w.id === 'b').tokens, null);
});

test('a cold restore serializes each saved trace once however many workers the chat has', async t => {
  const { indexThreads } = require('../hooks/band/threads');
  const dir = tempDir(t), projects = path.join(dir, 'projects'), folder = path.join(projects, 'shop');
  const sub = path.join(folder, 'chat', 'subagents'), key = 'chat-1', turns = 20, workers = 20, workerTurns = 5;
  fs.mkdirSync(sub, { recursive: true });
  const at = s => new Date(Date.UTC(2026, 9, 1, 10) + s * 1000).toISOString();
  const jsonl = records => records.map(r => JSON.stringify(r)).join('\n');
  const main = [];
  for (let i = 0; i < turns; i++) {
    main.push({ type: 'user', uuid: 'u' + i, timestamp: at(i * 60), message: { content: 'turn ' + i } });
    main.push({ type: 'assistant', timestamp: at(i * 60 + 5), message: { id: 'm' + i, model: 'test', usage: { input_tokens: 10 } } });
  }
  fs.writeFileSync(path.join(folder, 'chat.jsonl'), jsonl(main));
  for (let w = 0; w < workers; w++) {
    const log = [];
    for (let i = 0; i < workerTurns; i++) {
      const start = (w * workerTurns + i) * 30;
      log.push({ type: 'user', isSidechain: true, agentId: 'w' + w, uuid: `w${w}-${i}`, timestamp: at(start) });
      log.push({ type: 'assistant', isSidechain: true, agentId: 'w' + w, timestamp: at(start + 3), message: { id: `w${w}-${i}`, model: 'test', usage: { input_tokens: 5 } } });
    }
    fs.writeFileSync(path.join(sub, `agent-w${w}.jsonl`), jsonl(log));
  }
  fs.writeFileSync(path.join(dir, 'shop.csv'), [CSV_HEADER, boardRow(key)].join('\n'));

  const stringify = JSON.stringify;
  let serialized = 0;
  const spy = t.mock.method(JSON, 'stringify', function (value, ...rest) {
    if (Array.isArray(value?.anchors) && Array.isArray(value?.times)) serialized++;
    return stringify.call(this, value, ...rest);
  });
  const restored = await indexThreads(dir, projects, { key, restore: true });
  spy.mock.restore();
  assert.equal(restored.agents.length, workers);
  assert.ok(serialized <= 2 * (turns + workers * workerTurns), `serialized ${serialized} traces`);
});

test('a rounded ledger keeps both completed workers and a delayed save cannot erase the second', async t => {
  const { indexThreads } = require('../hooks/band/threads');
  const dir = tempDir(t), projects = path.join(dir, 'projects'), file = path.join(dir, 'shop.csv');
  const key = 'chat-1', row = boardRow(key).replace('5.0,100', '0.3,41');
  const first = { id: 'a', started: '2026-10-01 10:00', turns: 1, tokens: 11, agentMinutes: 0.1 };
  const second = { ...first, id: 'b', tokens: 20, agentMinutes: 0.25 };
  fs.writeFileSync(file, [CSV_HEADER, row].join('\n'));
  await indexThreads(dir, projects, { key, row, workers: [first, second] });
  const restore = async () => (await indexThreads(dir, projects, { key, restore: true })).agents.map(w => w.tokens);
  assert.deepEqual(await restore(), [11, 20]);

  // The other writer published its newer row and index between the scan and the lock.
  const older = row.replace('0.3,41', '0.1,21'), read = fs.readFileSync;
  let stale = true;
  t.mock.method(fs, 'readFileSync', (source, ...args) => {
    if (source !== file || !stale) return read(source, ...args);
    stale = false;
    return [CSV_HEADER, older].join('\n');
  });
  await indexThreads(dir, projects, { key, row: older, workers: [first] });
  assert.deepEqual(await restore(), [11, 20]);
});

test('a higher-turn short row limits worker usage even when a full ledger key exists', async t => {
  const dir = tempDir(t), projects = path.join(dir, 'projects'), folder = path.join(projects, 'shop');
  const id = '12345678-1000-4000-8000-000000000001', sub = path.join(folder, id, 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(folder, id + '.jsonl'), '');
  const row = (key, turns, tokens) => key + '-1,2026-10-01 10:00,shop,task,1,' + turns + ',2.0,' + tokens + ',0,,,,,,full,test,';
  fs.writeFileSync(path.join(dir, 'shop.csv'), [CSV_HEADER,
    row(id, 1, 42), row(id.slice(0, 8), 2, 22)].join('\n'));
  fs.writeFileSync(path.join(sub, 'agent-one.jsonl'), JSON.stringify({ type: 'assistant', timestamp: '2026-10-01T10:01:00Z',
    message: { id: 'm', model: 'test', usage: { input_tokens: 31 } } }));
  await runWriter({ indexThreads: true, dir, projects });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'))[id].agents[0].tokens, null);
  await runWriter({ file: path.join(dir, 'shop.csv'), header: CSV_HEADER, projects,
    key: id + '-1', row: row(id, 1, 42), transcript: path.join(folder, id + '.jsonl'),
    workers: [{ id: 'one', started: '2026-10-01 10:00', turns: 1, tokens: 31, agentMinutes: 1 }] });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'))[id].agents[0].tokens, null);
  fs.writeFileSync(path.join(folder, id.slice(0, -1) + '2.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'shop.csv'), [CSV_HEADER,
    row(id, 1, 12), row(id.slice(0, 8), 3, 56), row(id, 4, 123).replace(',1,4,', ',oops,4,')].join('\n'));
  await runWriter({ indexThreads: true, dir, projects });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'))[id].agents[0].tokens, null);
});

test('resume indexes old worker logs before the first live save, with or without a short key', async t => {
  const dir = tempDir(t), projects = path.join(dir, 'projects'), folder = path.join(projects, 'shop');
  const file = path.join(dir, 'shop.csv');
  for (const prefix of ['12345678', '9abcdef0']) {
    const id = prefix + '-1000-4000-8000-000000000001', key = id + '-1', legacyKey = prefix + '-1';
    const sub = path.join(folder, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(folder, id + '.jsonl'), '');
    const worker = path.join(sub, 'agent-one.jsonl');
    const reply = { type: 'assistant', timestamp: '2026-10-01T10:01:00Z', message: { id: 'm', model: 'test', usage: { input_tokens: 11 } } };
    fs.writeFileSync(worker, JSON.stringify(reply));
    const short = prefix === '9abcdef0';
    fs.writeFileSync(file, [CSV_HEADER, boardRow(short ? legacyKey : key).replace('same-title', 'Old\rtask')].join('\n'));
    if (short) await runWriter({ indexThreads: true, dir, projects });
    const result = JSON.parse(await runWriter({ read: true, claimLegacy: true, file, project: 'shop', key, legacyKey, projects }));
    assert.equal(result.workers[0].tokens, 11);
    if (short) await runWriter({ file, header: CSV_HEADER, key, projects, row: boardRow(key), workers: result.workers });
    const next = { ...reply, message: { ...reply.message, id: 'm2', usage: { input_tokens: 22 } } };
    fs.appendFileSync(worker, '\n' + JSON.stringify(next));
    fs.writeFileSync(file, [CSV_HEADER, boardRow(key).replace('100,0', '122,0')].join('\n'));
    const resumed = JSON.parse(await runWriter({ read: true, claimLegacy: true, file, project: 'shop', key, legacyKey, projects }));
    assert.equal(resumed.workers[0].tokens, 33);
    await runWriter({ file, header: CSV_HEADER, key, projects, row: boardRow(key).replace(',1,5.0,100,', ',2,5.0,133,'), workers: resumed.workers });
    await runWriter({ indexThreads: true, dir, projects });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'))[id].agents[0].tokens, 33);
  }
});

test('resume preserves old worker usage and a new snapshot cannot inherit it from a missing transcript', async t => {
  const dir = tempDir(t), projects = path.join(dir, 'projects'), folder = path.join(projects, 'shop');
  const sub = path.join(folder, 'chat', 'subagents'), transcript = path.join(folder, 'chat.jsonl');
  const file = path.join(dir, 'shop.csv'), index = path.join(dir, 'board-threads.json');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(transcript, '');
  const reply = { type: 'assistant', timestamp: '2026-10-01T10:01:00Z', message: { id: 'm', model: 'test', usage: { input_tokens: 11 } } };
  fs.writeFileSync(path.join(sub, 'agent-one.jsonl'), JSON.stringify(reply));
  const row = boardRow('chat-1');
  fs.writeFileSync(file, [CSV_HEADER, row].join('\n'));
  const refresh = async () => {
    await runWriter({ indexThreads: true, dir, projects });
    return JSON.parse(fs.readFileSync(index, 'utf8')).chat.agents[0].tokens;
  };
  assert.equal(await refresh(), 11);
  for (const counters of ['"8",0', '8,']) {
    fs.writeFileSync(file, [CSV_HEADER, row.replace('100,0', counters)].join('\n'));
    assert.equal(await refresh(), null);
  }
  fs.writeFileSync(file, [CSV_HEADER, row].join('\n'));
  assert.equal(await refresh(), 11);
  await runWriter({ file, header: CSV_HEADER, key: 'chat-1', row: row.replace(',1,5.0,', ',2,5.0,'), transcript, workers: [], projects });
  assert.equal(await refresh(), 11);
  fs.unlinkSync(transcript);
  fs.appendFileSync(file, boardRow('chat-2').replace(',1,5.0,', ',3,5.0,') + '\n');
  assert.equal(await refresh(), null);
});

test('origin and desktop IDs identify real chats, side sessions and worker counters independently of folder names', async t => {
  const { indexThreads } = require('../hooks/band/threads');
  const dir = tempDir(t), projects = path.join(dir, 'projects'), desktop = path.join(dir, 'desktop');
  const logs = path.join(projects, 'same-folder'), app = path.join(desktop, 'account', 'workspace');
  fs.mkdirSync(logs, { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  const ids = ['main', 'side', 'job', 'unknown', 'linked', 'archived'];
  fs.writeFileSync(path.join(dir, 'shop.csv'), [CSV_HEADER, ...ids.map(id => boardRow(id + '-1'))].join('\n'));
  const save = (file, ...records) => fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n'));
  for (const [id, turnOrigin] of [['main', 'human'], ['side', 'host_synthetic'], ['job', 'sdk'], ['unknown'], ['linked', 'sdk']]) {
    save(path.join(logs, id + '.jsonl'), { type: 'user', isMeta: true, turnOrigin: 'human' },
      { type: 'user', turnOrigin, entrypoint: 'claude-desktop', sessionId: id,
        parentSessionId: id === 'linked' ? 'main' : undefined, message: { content: 'same prompt' } });
  }
  for (const id of ['main', 'side', 'archived']) {
    const sessionId = 'desk-' + id;
    save(path.join(app, sessionId + '.json'), { recordKind: id === 'main' ? undefined : 'ccd', sessionId, cliSessionId: id, title: 'Same title',
      cwd: path.join(dir, 'real-project'), spawnedFrom: id === 'side' ? { sessionId: 'desk-main' } : undefined });
  }
  const unrelated = { sessionId: 'desk-unknown', cliSessionId: 'unknown', cwd: path.join(dir, 'wrong-project') };
  save(path.join(app, 'desk-unknown.json'), { ...unrelated, recordKind: 'other' });
  save(path.join(app, 'mismatched.json'), unrelated);
  const sub = path.join(logs, 'main', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const worker = { isSidechain: true, agentId: 'a', sessionId: 'main' };
  const reply = { ...worker, type: 'assistant', timestamp: '2026-12-10T00:01:00Z',
    message: { id: 'm', model: 'test', usage: { input_tokens: 4, output_tokens: 6 } } };
  const prompt = { ...worker, type: 'user', timestamp: '2026-12-10T00:00:00Z' };
  save(path.join(sub, 'agent-a.jsonl'), prompt, reply, reply, prompt, reply);
  await indexThreads(dir, projects, undefined, desktop);
  const data = JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'));
  assert.equal(data.main.kind, 'chat');
  assert.equal(data.archived.kind, 'chat');
  assert.equal(data.main.project, 'real-project');
  assert.equal(data.side.kind, 'child');
  assert.equal(data.side.parent, 'main');
  assert.equal(data.linked.parent, 'main');
  assert.equal(data.job.kind, 'automated');
  assert.equal(data.unknown.kind, undefined);
  const [a] = data.main.agents;
  assert.deepEqual([a.id, a.tokens, a.agentMinutes, a.turns], ['a', 10, 1, 1]);
  assert.ok(!JSON.stringify(data).includes('same prompt'));
  const transcript = path.join(logs, 'unknown.jsonl');
  fs.unlinkSync(transcript);
  await indexThreads(dir, projects, { key: 'unknown-1', interactive: true, transcript }, desktop);
  save(transcript, { type: 'user', timestamp: prompt.timestamp });
  for (let i = 0; i < 2; i++) {
    await indexThreads(dir, projects, undefined, desktop);
    const { unknown } = JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'));
    assert.deepEqual([unknown.kind, unknown.firstTurn], ['chat', Date.parse(prompt.timestamp)]);
  }
});

test('worktree copies keep the first origin, repository and each distinct worker reply on refresh', async t => {
  const { indexThreads } = require('../hooks/band/threads');
  const dir = tempDir(t), projects = path.join(dir, 'projects'), desktop = path.join(dir, 'desktop');
  const repo = path.join(dir, 'shop'), cwd = path.join(repo, 'src');
  fs.mkdirSync(cwd, { recursive: true });
  require('node:child_process').execFileSync('git', ['init', '-q', repo]);
  const app = path.join(desktop, 'account', 'workspace');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(app, 'desk.json'), JSON.stringify({ sessionId: 'desk', cliSessionId: 'chat', cwd }));
  const row = boardRow('chat-1');
  fs.writeFileSync(path.join(dir, 'shop.csv'), [CSV_HEADER, row, boardRow('job-1'), boardRow('unknown-1')].join('\n'));
  const timestamp = n => new Date(n * 1000).toISOString();
  const prompt = (time, turnOrigin) => ({ type: 'user', timestamp: timestamp(time), turnOrigin });
  const pair = n => [prompt(n), { type: 'assistant', timestamp: timestamp(n + 1),
    message: { id: 'm' + n, model: 'test', usage: { input_tokens: n } } }];
  for (const n of [10, 20]) {
    const root = path.join(projects, String(n)), sub = path.join(root, 'chat', 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    // Both unanswered prompts follow the saved worker replies.
    fs.writeFileSync(path.join(root, 'chat.jsonl'), JSON.stringify(prompt(n + 20, n === 10 ? 'human' : 'sdk')));
    fs.writeFileSync(path.join(root, 'job.jsonl'), JSON.stringify(prompt(n, n === 10 ? 'sdk' : 'human')));
    fs.writeFileSync(path.join(root, 'unknown.jsonl'), JSON.stringify(prompt(30 - n, n === 10 ? 'sdk' : undefined)));
    fs.writeFileSync(path.join(sub, 'agent-a.jsonl'), [...pair(2), ...pair(n)].map(r => JSON.stringify(r)).join('\n'));
  }
  // A worktree may have only the main log or only a worker with copied main replies.
  const main = path.join(projects, 'main'), sub = path.join(projects, 'worker', 'chat', 'subagents');
  fs.mkdirSync(main);
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(main, 'chat.jsonl'), pair(4).map(r => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(path.join(sub, 'agent-b.jsonl'), [...pair(4), ...pair(7)].map(r => JSON.stringify(r)).join('\n'));
  const transcript = path.join(projects, '20', 'chat.jsonl');
  const resumed = { key: 'chat-1', row, transcript, workers: [{ id: 'a', turns: 1, tokens: 20 }] };
  for (const live of [undefined, { key: 'chat-1', restore: true }, resumed, { ...resumed, agentId: 'a' }, resumed]) {
    await indexThreads(dir, projects, live, desktop);
    const { chat, job, unknown } = JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'));
    assert.equal(unknown.kind, undefined);
    assert.deepEqual([chat.kind, chat.project, job.kind], ['chat', 'shop', 'automated']);
    assert.deepEqual([chat.agents[0].tokens, chat.agents[0].turns], [32, 3]);
    assert.deepEqual([chat.agents[1].tokens, chat.agents[1].turns], [7, 1]);
  }
});
