const assert = require('node:assert/strict');
const test = require('node:test');

test('parseCsv treats quotes inside unquoted fields as literal characters', async () => {
  const { parseCsv } = await import('../hooks/band/rows.mjs');
  const csv = [
    'key,name,cost_usd',
    'session-1,10" display fix,0.05',
    'session-2,Fix "login" bug,0.10',
    'session-3,"Quoted, ""value""",0.20',
  ].join('\n');

  const rows = parseCsv(csv);
  assert.deepEqual(rows, [
    ['key', 'name', 'cost_usd'],
    ['session-1', '10" display fix', '0.05'],
    ['session-2', 'Fix "login" bug', '0.10'],
    ['session-3', 'Quoted, "value"', '0.20'],
  ]);
});
