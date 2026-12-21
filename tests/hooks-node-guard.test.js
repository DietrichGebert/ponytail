const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const hooksJson = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'claude-codex-hooks.json'), 'utf8'));

const commands = [];
for (const entries of Object.values(hooksJson.hooks)) {
  for (const entry of entries) {
    for (const hook of entry.hooks || []) {
      if (hook.command) commands.push(hook.command);
    }
  }
}

test('hooks JSON exposes the node-based commands', () => {
  assert.ok(commands.length >= 3, `expected at least 3 hook commands, got ${commands.length}`);
  assert.ok(commands.every((command) => command.includes('node ')), 'every hook command should run node');
});

// The 4.x guard: without Node.js installed, every hook must skip quietly
// (exit 0) instead of spraying exit-127 errors over every session (#1752).
test('every hook command is guarded with `command -v node ... || exit 0` (#1752)', () => {
  for (const command of commands) {
    assert.match(
      command,
      /command -v node >\/dev\/null 2>&1 && .* \|\| exit 0/,
      `command must be guarded so it exits 0 without node: ${command}`
    );
  }
});

// Behavior check when we can actually strip node from the PATH (CI/Linux and
// environments where the node dir names give it away).
const strippedPath = process.env.PATH
  .split(path.delimiter)
  .filter((p) => !/node/i.test(p))
  .concat(process.platform === 'win32' ? ['C:\\Windows\\System32', 'C:\\Windows'] : ['/usr/bin', '/bin'])
  .join(path.delimiter);

const nodeReallyMissing = spawnSync('sh', ['-c', 'command -v node >/dev/null 2>&1; echo $?'], {
  encoding: 'utf8',
  timeout: 5000,
  env: { CLAUDE_PLUGIN_ROOT: root, PATH: strippedPath, HOME: process.env.HOME || '', TMPDIR: process.env.TMPDIR || '/tmp' }
}).stdout?.trim() === '1';

test('guarded hook commands exit 0 when node is missing (#1752)', { skip: !nodeReallyMissing }, () => {
  for (const command of commands) {
    const result = spawnSync('sh', ['-c', command], {
      encoding: 'utf8',
      timeout: 5000,
      env: {
        CLAUDE_PLUGIN_ROOT: root,
        PATH: strippedPath,
        HOME: process.env.HOME || '',
        TMPDIR: process.env.TMPDIR || process.env.TEMP || '/tmp'
      }
    });
    assert.equal(
      result.status,
      0,
      `command must exit 0 without node (got ${result.status}): ${command}\nstderr: ${result.stderr}`
    );
  }
});
