#!/usr/bin/env node
// The board's period selector: rolling windows, month to date and last month.

const test = require('node:test');
const assert = require('node:assert/strict');

const loaded = import('../hooks/band/periods.mjs');

const day = (y, m, d) => new Date(y, m - 1, d, 12);
const range = async (period, now, earliest) => (await loaded).periodRange(period, now.getTime(), earliest);

test('a rolling period keeps its window and the one before it', async () => {
  const r = await range('7', day(2026, 10, 15));
  assert.deepEqual(r.keys, ['2026-10-09', '2026-10-10', '2026-10-11', '2026-10-12', '2026-10-13', '2026-10-14', '2026-10-15']);
  assert.deepEqual(r.prev, ['2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08']);
  assert.equal(r.label, 'last 7 days');
  assert.equal(r.prevLabel, 'vs previous 7 days');
  assert.equal(r.all, false);
});

test('a rolling period crosses a month boundary', async () => {
  const r = await range('30', day(2026, 3, 2));
  assert.equal(r.keys.length, 30);
  assert.equal(r.keys[29], '2026-03-02');
  assert.equal(r.keys[0], '2026-02-01');
  assert.equal(r.prev[0], '2026-01-02');
  assert.equal(r.prev[29], '2026-01-31');
});

test('all time spans the earliest session, and never less than a week', async () => {
  const r = await range('0', day(2026, 10, 15), '2026-10-01 10:00');
  assert.equal(r.all, true);
  assert.deepEqual(r.prev, []);
  assert.equal(r.keys.length, 15);
  assert.equal(r.keys[0], '2026-10-01');
  assert.equal(r.keys[14], '2026-10-15');
  assert.equal((await range('0', day(2026, 10, 15), '2026-10-14 10:00')).keys.length, 7);
  assert.equal((await range('0', day(2026, 10, 15))).keys.length, 30);
});

test('month to date compares with the same days of last month', async () => {
  const r = await range('mtd', day(2026, 10, 15));
  assert.equal(r.keys[0], '2026-10-01');
  assert.equal(r.keys[14], '2026-10-15');
  assert.deepEqual(r.prev, ['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05', '2026-09-06', '2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11', '2026-09-12', '2026-09-13', '2026-09-14', '2026-09-15']);
  assert.equal(r.label, 'month to date');
  assert.equal(r.prevLabel, 'vs same days last month');
});

test('month to date in a short month compares with all the month before it', async () => {
  const r = await range('mtd', day(2027, 3, 31));
  assert.equal(r.keys.length, 31);
  assert.equal(r.prev.length, 28, 'February 2027 has 28 days');
  assert.equal(r.prev[27], '2027-02-28');
});

test('last month is the whole calendar month before, across a year boundary', async () => {
  const r = await range('last', day(2027, 1, 5));
  assert.equal(r.keys[0], '2026-12-01');
  assert.equal(r.keys[30], '2026-12-31');
  assert.equal(r.prev[0], '2026-11-01');
  assert.equal(r.prev[29], '2026-11-30');
  assert.equal(r.label, 'last month');
  assert.equal(r.prevLabel, 'vs previous month');
});

test('last month follows a leap February', async () => {
  const r = await range('last', day(2028, 3, 3));
  assert.equal(r.keys.length, 29);
  assert.equal(r.keys[28], '2028-02-29');
});
