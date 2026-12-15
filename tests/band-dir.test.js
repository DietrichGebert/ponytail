#!/usr/bin/env node
// Band state lives outside the config folder (#1457): an explicit PONYTAIL_BAND_DIR
// wins, then XDG_STATE_HOME, then the platform's own state folder. The old config
// folder is kept readable by copying what it holds, once, without deleting it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { migrateBandDir, legacyBandDir, resolveBandDir } = require('../hooks/ponytail-band-dir');

const home = '/home/u';
const winHome = 'C:\\Users\\u';

test('an explicit PONYTAIL_BAND_DIR wins on every platform', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    assert.equal(resolveBandDir({ PONYTAIL_BAND_DIR: '/custom/band', XDG_STATE_HOME: '/state' }, platform, home), '/custom/band');
  }
});

test('an explicit XDG_STATE_HOME wins over the platform default', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    const join = platform === 'win32' ? path.win32.join : path.posix.join;
    assert.equal(resolveBandDir({ XDG_STATE_HOME: '/state' }, platform, home), join('/state', 'ponytail', 'band'));
  }
});

test('each platform falls back to its own state folder', () => {
  assert.equal(resolveBandDir({}, 'linux', home), path.posix.join(home, '.local', 'state', 'ponytail', 'band'));
  assert.equal(resolveBandDir({}, 'darwin', home), path.posix.join(home, 'Library', 'Application Support', 'Ponytail', 'band'));
  assert.equal(resolveBandDir({}, 'win32', winHome), path.win32.join(winHome, 'AppData', 'Local', 'ponytail', 'band'));
  assert.equal(resolveBandDir({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32', winHome),
    path.win32.join('C:\\Users\\u\\AppData\\Local', 'ponytail', 'band'));
});

test('the legacy folder is the one older versions wrote', () => {
  assert.equal(legacyBandDir({}, 'linux', home), path.posix.join(home, '.config', 'ponytail', 'band'));
  assert.equal(legacyBandDir({ XDG_CONFIG_HOME: '/cfg' }, 'linux', home), path.posix.join('/cfg', 'ponytail', 'band'));
  assert.equal(legacyBandDir({}, 'win32', winHome), path.win32.join(winHome, '.config', 'ponytail', 'band'));
});

test('migration copies what is missing, keeps the old files, and never overwrites newer data', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-band-dir-'));
  try {
    const from = path.join(root, 'config', 'ponytail', 'band');
    const to = path.join(root, 'state', 'ponytail', 'band');
    fs.mkdirSync(from, { recursive: true });
    fs.writeFileSync(path.join(from, 'shop.csv'), 'old-shop');
    fs.writeFileSync(path.join(from, 'board-threads.json'), 'old-threads');
    fs.writeFileSync(path.join(from, 'board.html'), 'old-board');
    fs.mkdirSync(to, { recursive: true });
    fs.writeFileSync(path.join(to, 'shop.csv'), 'new-shop');

    assert.deepEqual(migrateBandDir(from, to).sort(), ['board-threads.json', 'board.html']);
    assert.equal(fs.readFileSync(path.join(to, 'shop.csv'), 'utf8'), 'new-shop', 'a newer ledger is never overwritten');
    assert.equal(fs.readFileSync(path.join(to, 'board-threads.json'), 'utf8'), 'old-threads');
    assert.equal(fs.readFileSync(path.join(from, 'shop.csv'), 'utf8'), 'old-shop', 'the old folder is left in place');
    assert.deepEqual(migrateBandDir(from, to), [], 'a second run copies nothing');
    assert.deepEqual(migrateBandDir(path.join(root, 'missing'), to), [], 'no legacy folder: nothing to do');
    assert.deepEqual(migrateBandDir(from, from), [], 'the same folder is not copied onto itself');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
