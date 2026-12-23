#!/usr/bin/env node
// Cursor hooks.json holds the user's own hooks next to ponytail's entries.
// install/uninstall must publish it atomically so a failed save cannot truncate
// or corrupt that file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const hooks = require('../scripts/cursor-hooks');

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-cursor-atomic-'));
  const prior = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const file = path.join(home, '.cursor', 'hooks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return { home, file };
}

test('a failed hooks.json publish keeps the existing file intact and cleans its temp file', (t) => {
  const { file } = tempHome(t);
  const original = JSON.stringify({
    version: 1,
    hooks: { sessionStart: [{ command: './hooks/their-session.sh' }] },
  }, null, 2) + '\n';
  fs.writeFileSync(file, original);

  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('simulated rename failure'); });
  assert.throws(() => hooks.install('user'), /simulated rename failure/);
  rename.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), original, 'failed save must not touch hooks.json');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['hooks.json'], 'temp file must be removed');

  assert.equal(hooks.install('user'), file);
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(config.hooks.sessionStart[0], { command: './hooks/their-session.sh' });
  assert.equal(config.hooks.sessionStart.length, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['hooks.json']);
});

test('install keeps an existing hooks.json mode on POSIX', { skip: process.platform === 'win32' }, (t) => {
  const { file } = tempHome(t);
  fs.writeFileSync(file, '{"version":1,"hooks":{}}\n');
  fs.chmodSync(file, 0o640);
  hooks.install('user');
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['hooks.json']);
});

test('install follows a symlinked hooks.json instead of replacing the link', { skip: process.platform === 'win32' }, (t) => {
  const { home, file } = tempHome(t);
  const target = path.join(home, 'dotfiles-hooks.json');
  fs.writeFileSync(target, '{"version":1,"hooks":{}}\n');
  fs.symlinkSync(target, file);
  hooks.install('user');
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(file), target);
  const config = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(config.hooks.beforeSubmitPrompt.length, 1);
  assert.deepEqual(fs.readdirSync(home).filter((name) => name.endsWith('.tmp')), []);
});
