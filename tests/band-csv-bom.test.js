#!/usr/bin/env node
// A task ledger saved with a UTF-8 BOM (Windows Notepad, Excel, PowerShell redirection)
// must read like a plain one: the BOM is not part of the first column name.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const { ledgerRows, upsertLedger } = require('../hooks/band/ledger');
const { CSV_HEADER, mergeRows } = require('../hooks/ponytail-band-import');

const HEADER = 'key,started,project,name,cost_usd,turns,agent_minutes,tokens_total,tokens_output,reuse_pct,reused,new,callers_open,tests,level,model,import_usage';
const ROW = 'aaaa-1,2026-10-15 12:00,shop,Fix cart,0.50,2,1.5,40000,900,50,2,2,1,1 passed,full,claude-opus-5-5,';
const OLD = 'bbbb-1,2026-10-14 09:00,shop,Old task,0.10,1,1.0,100,10,,,,,,full,claude-opus-5-5,';

test('parseCsv strips a leading BOM without shifting raw rows', async () => {
  const { parseCsv, taskReader } = await import('../hooks/band/rows.mjs');
  const raw = [];
  const [head, ...rows] = parseCsv('\uFEFF' + HEADER + '\n' + ROW + '\n', raw);
  assert.equal(head[0], 'key');
  assert.equal(raw[0], HEADER);
  assert.equal(raw[1], ROW);
  const task = taskReader(head)(rows[0]);
  assert.deepEqual([task.key, task.turns, task.tokens, task.cost], ['aaaa-1', 2, 40000, 0.5]);
});

test('a BOM ledger keeps a clean header through reads, upserts and merges', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-bom-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'shop.csv');

  assert.deepEqual(ledgerRows('\uFEFFkey,value\nold,1\n'), ['old,1']);

  fs.writeFileSync(file, '\uFEFF' + HEADER + '\n' + OLD + '\n');
  const read = spawnSync(process.execPath, [path.join(root, 'hooks', 'band', 'ledger.js')], {
    input: JSON.stringify({ read: true, file, key: 'bbbb-1', legacyKey: 'bbbb-1', claimLegacy: false }),
    encoding: 'utf8',
  });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stdout, HEADER + '\n' + OLD);

  upsertLedger(file, HEADER, 'bbbb-1', OLD.replace('Old task', 'Renamed'));
  const updated = fs.readFileSync(file, 'utf8');
  assert.equal(updated, HEADER + '\n' + OLD.replace('Old task', 'Renamed') + '\n');
  assert.ok(!updated.includes('\uFEFF'));

  const merged = mergeRows('\uFEFF' + HEADER + '\n' + OLD + '\n', [ROW]);
  assert.equal(merged.added, 1);
  assert.equal(merged.text, CSV_HEADER + '\n' + OLD + '\n' + ROW + '\n');
});
