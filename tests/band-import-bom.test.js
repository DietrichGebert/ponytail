const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CSV_HEADER, readRecords, run, sessionStats } = require('../hooks/ponytail-band-import');

const records = [
  { type: 'user', cwd: '/work/shop', timestamp: '2026-10-01T10:00:00Z', origin: { kind: 'human' }, message: { content: 'Fix cart' } },
  { type: 'assistant', timestamp: '2026-10-01T10:00:10Z', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 100, output_tokens: 10 } } },
];
const jsonl = rows => rows.map(record => JSON.stringify(record)).join('\n') + '\n';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-bom-transcript-'));
  const before = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const claude = process.env.CLAUDE_CONFIG_DIR = path.join(dir, 'claude');
  const config = process.env.XDG_CONFIG_HOME = path.join(dir, 'config');
  const projects = path.join(claude, 'projects');
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, claude, config, projects };
}

test('readRecords keeps the first record of a BOM-prefixed JSONL transcript', (t) => {
  const { dir } = fixture(t);
  const file = path.join(dir, 'bom.jsonl');
  fs.writeFileSync(file, '\uFEFF' + jsonl(records));
  const parsed = readRecords(file);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].message.content, 'Fix cart');
  const stats = sessionStats(parsed);
  assert.deepEqual([stats.name, stats.turns, stats.tokens], ['Fix cart', 1, 110]);
});

test('a BOM inside a JSON string is not stripped', (t) => {
  const { dir } = fixture(t);
  const file = path.join(dir, 'inner.jsonl');
  fs.writeFileSync(file, jsonl([{ type: 'custom-title', customTitle: '\uFEFFKeep' }]));
  assert.equal(readRecords(file)[0].customTitle, '\uFEFFKeep');
});

test('a BOM-prefixed transcript is imported with its first prompt', (t) => {
  const { config, projects } = fixture(t);
  const folder = path.join(projects, '-work-shop');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'abcd1234-1111-4111-8111-111111111111.jsonl'), '\uFEFF' + jsonl(records));

  assert.deepEqual(run(), { sessions: 1, added: 1 });
  const csv = fs.readFileSync(path.join(config, 'ponytail', 'band', 'shop.csv'), 'utf8');
  assert.ok(csv.includes(',shop,Fix cart,'), csv);
  assert.equal(csv.trimEnd().split('\n')[1].split(',')[5], '1');
});

test('a BOM-prefixed transcript is classified as a chat in the board index', (t) => {
  const { config, projects } = fixture(t);
  const id = 'abcd1234-1111-4111-8111-111111111111';
  const folder = path.join(projects, '-work-shop');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, id + '.jsonl'), '\uFEFF' + jsonl(records));
  const bandDir = path.join(config, 'ponytail', 'band');
  fs.mkdirSync(bandDir, { recursive: true });
  fs.writeFileSync(path.join(bandDir, 'shop.csv'), [CSV_HEADER,
    `${id}-1,2026-10-01 10:00,shop,Fix cart,0.10,1,1.0,110,10,,,,,,import,claude-opus-5-5,`].join('\n') + '\n');

  const result = spawnSync(process.execPath, [path.join(__dirname, '../hooks/band/ledger.js')], {
    input: JSON.stringify({ indexThreads: true, dir: bandDir, projects }),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const index = JSON.parse(fs.readFileSync(path.join(bandDir, 'board-threads.json'), 'utf8'));
  assert.equal(index[id].kind, 'chat');
});
