#!/usr/bin/env node
// Project path canonicalization and per-host project-dir isolation in hooks/ponytail-runtime.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const { canonicalProjectKey } = require('../hooks/ponytail-runtime');

for (const key of [
  'CURSOR_VERSION', 'CURSOR_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'CLAUDE_PLUGIN_ROOT',
  'CLAUDE_CONFIG_DIR', 'PLUGIN_DATA', 'COPILOT_PLUGIN_DATA', 'QODER_SESSION_ID',
  'CODEBUDDY_PLUGIN_ROOT', 'CODEBUDDY_CONFIG_DIR', 'PONYTAIL_DEFAULT_MODE',
  'PONYTAIL_MAP', 'XDG_CONFIG_HOME',
]) {
  delete process.env[key];
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-runtime-iso-'));
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));

function runHook(script, env, input = '') {
  return spawnSync(process.execPath, [path.join(root, 'hooks', script)], {
    env: { ...process.env, PONYTAIL_MAP: '0', ...env },
    input,
    encoding: 'utf8',
  });
}

test('canonicalProjectKey collapses POSIX trailing slashes and dot segments while keeping roots', () => {
  assert.equal(canonicalProjectKey('/work/repo-a', 'darwin'), '/work/repo-a');
  assert.equal(canonicalProjectKey('/work/repo-a/', 'darwin'), '/work/repo-a');
  assert.equal(canonicalProjectKey('/work/repo-a///', 'darwin'), '/work/repo-a');
  assert.equal(canonicalProjectKey('/work/./repo-a/../repo-a/', 'darwin'), '/work/repo-a');
  assert.equal(canonicalProjectKey('/', 'darwin'), '/');
  assert.equal(canonicalProjectKey('///', 'darwin'), '/');
  assert.notEqual(
    canonicalProjectKey('/Work/Repo', 'linux'),
    canonicalProjectKey('/work/repo', 'linux'),
    'POSIX paths remain case-sensitive',
  );
  assert.equal(canonicalProjectKey('   ', 'darwin'), '');
  assert.equal(canonicalProjectKey('', 'darwin'), '');
});

test('canonicalProjectKey normalizes Windows separators, trailing slashes, and casing', () => {
  const expected = 'c:\\work\\repo';
  assert.equal(canonicalProjectKey('C:\\Work\\Repo', 'win32'), expected);
  assert.equal(canonicalProjectKey('C:\\Work\\Repo\\', 'win32'), expected);
  assert.equal(canonicalProjectKey('c:/work/repo/', 'win32'), expected);
  assert.equal(canonicalProjectKey('C:\\Work\\.\\sub\\..\\Repo\\', 'win32'), expected);
  assert.equal(canonicalProjectKey('C:\\', 'win32'), 'c:\\');
  assert.equal(canonicalProjectKey('c:/', 'win32'), 'c:\\');
  assert.equal(canonicalProjectKey('\\\\Server\\Share\\Repo\\', 'win32'), '\\\\server\\share\\repo');
  assert.equal(canonicalProjectKey('\\\\Server\\Share', 'win32'), '\\\\server\\share\\');
  assert.equal(canonicalProjectKey('\\\\server\\share\\', 'win32'), '\\\\server\\share\\');
});

test('CLAUDE_PROJECT_DIR with and without a trailing separator shares one mode file', () => {
  const home = path.join(temp, 'claude-slash-home');
  const repo = path.join(temp, 'claude-slash-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  const base = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') };
  const activate = runHook('ponytail-activate.js', {
    ...base,
    CLAUDE_PROJECT_DIR: repo,
    PONYTAIL_DEFAULT_MODE: 'ultra',
  });
  assert.equal(activate.status, 0, activate.stderr);

  const sub = runHook('ponytail-subagent.js', {
    ...base,
    CLAUDE_PROJECT_DIR: repo + path.sep,
  });
  assert.equal(sub.status, 0, sub.stderr);
  assert.match(JSON.parse(sub.stdout).hookSpecificOutput.additionalContext, /level: ultra/);

  const modesDir = path.join(home, '.claude', 'ponytail-modes');
  const files = fs.readdirSync(modesDir);
  assert.equal(files.length, 1, 'same project with trailing slash must hash to one file');
  assert.equal(files.filter((f) => f.endsWith('.tmp')).length, 0);
});

test('non-Cursor host ignores CURSOR_PROJECT_DIR when CLAUDE_PROJECT_DIR is unset', () => {
  const home = path.join(temp, 'non-cursor-home');
  const repo = path.join(temp, 'non-cursor-repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });

  const activate = runHook('ponytail-activate.js', {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    CURSOR_PROJECT_DIR: repo,
    PONYTAIL_DEFAULT_MODE: 'lite',
  });
  assert.equal(activate.status, 0, activate.stderr);
  assert.equal(fs.readFileSync(path.join(home, '.claude', '.ponytail-active'), 'utf8'), 'lite');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'ponytail-modes')), false);
});
