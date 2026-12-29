const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CSV_HEADER, run } = require('../hooks/ponytail-band-import');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-ledger-read-'));
  const before = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude');
  process.env.XDG_CONFIG_HOME = path.join(dir, 'config');
  // run() reads Codex too; without a home of its own the test would import the machine's sessions.
  process.env.CODEX_HOME = path.join(dir, 'codex');
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const projects = path.join(dir, 'claude', 'projects', '-work-shop');
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, 'bbbb2222-0000.jsonl'), [
    { type: 'user', cwd: '/work/shop', timestamp: '2026-10-01T10:00:00Z', origin: { kind: 'human' }, message: { content: 'New session' } },
    { type: 'assistant', timestamp: '2026-10-01T10:00:10Z', message: { id: 'new', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10 } } },
  ].map(record => JSON.stringify(record)).join('\n'));
  const ledger = path.join(dir, 'config', 'ponytail', 'band', 'shop.csv');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  const original = `${CSV_HEADER}\naaaa1111-1,2026-09-01 09:00,shop,Previous session,1.00,1,1.0,100,10,,,,,,full,claude-opus-5-5\n`;
  fs.writeFileSync(ledger, original);
  return { ledger, original };
}

test('a write-only target ledger retains its original bytes', {
  skip: process.platform === 'win32' || process.getuid() === 0,
}, t => {
  const { ledger, original } = fixture(t);
  fs.chmodSync(ledger, 0o200);
  try {
    assert.throws(run, { code: 'EACCES' });
  } finally {
    fs.chmodSync(ledger, 0o600);
  }
  assert.equal(fs.readFileSync(ledger, 'utf8'), original);
});

test('a failed sibling read blocks import until deduplication can see its row', t => {
  const { ledger, original } = fixture(t);
  const sibling = path.join(path.dirname(ledger), 'worktree.csv');
  const live = CSV_HEADER + '\nbbbb2222-1,live session\n';
  fs.writeFileSync(sibling, live);
  const read = fs.readFileSync;
  const failure = Object.assign(new Error('sibling read failed'), { code: 'EIO' });
  const stub = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === sibling) throw failure;
    return read(file, ...args);
  });
  assert.throws(run, error => error === failure);
  stub.mock.restore();
  assert.equal(read(ledger, 'utf8'), original);
  assert.equal(read(sibling, 'utf8'), live);
  assert.deepEqual(run(), { sessions: 1, added: 0 });
});

for (const operation of ['statSync', 'readFileSync']) {
  test(`a sibling removed before ${operation} still permits import`, t => {
    const { ledger, original } = fixture(t);
    const sibling = path.join(path.dirname(ledger), 'worktree.csv');
    fs.writeFileSync(sibling, CSV_HEADER);
    const perform = fs[operation];
    t.mock.method(fs, operation, (file, ...args) => {
      if (file === sibling) fs.unlinkSync(sibling);
      return perform(file, ...args);
    });
    assert.deepEqual(run(), { sessions: 1, added: 1 });
    const csv = fs.readFileSync(ledger, 'utf8');
    assert.ok(csv.startsWith(original));
    assert.ok(csv.includes('bbbb2222-'));
    assert.ok(!fs.existsSync(sibling));
  });
}
