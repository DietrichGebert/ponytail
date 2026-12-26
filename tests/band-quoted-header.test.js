const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ledgerRows, upsertLedger } = require('../hooks/band/ledger');
const { CSV_HEADER, mergeRows } = require('../hooks/ponytail-band-import');

test('a quoted CSV header is not returned as a task row', () => {
  assert.deepEqual(ledgerRows('"key","name"\n"session","Old"\n'), ['"session","Old"']);
  assert.deepEqual(ledgerRows('"key","name","cost_usd"\n"session","New","1.25"\n'), ['"session","New","1.25"']);
});

test('updating a quoted-header ledger keeps one header and replaces its row', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-quoted-header-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'shop.csv');
  fs.writeFileSync(file, '"key","value"\n"session","old"\n');

  upsertLedger(file, 'key,value', 'session', 'session,new');

  assert.equal(fs.readFileSync(file, 'utf8'), 'key,value\nsession,new\n');
});

test('importing into a quoted-header ledger keeps one header', () => {
  const merged = mergeRows('"key","value"\n"session","old"\n', ['new,row']);

  assert.equal(merged.added, 1);
  assert.equal(merged.text, CSV_HEADER + '\n"session","old"\nnew,row\n');
});
