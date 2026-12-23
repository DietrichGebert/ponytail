#!/usr/bin/env node
// Hermes parity with the Claude hook, pi extension and OpenCode plugin:
// `/ponytail default <mode>` persists config.json defaultMode for new sessions
// without changing the current session's level, and never overwrites a broken file.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const USAGE = 'Usage: /ponytail default <lite|full|ultra|off>';

// ponytail: probe once; on Windows `python3` is the Store-alias stub that fails
// even when Python is installed, so fall back to `python`.
let pythonCmd;
function pythonExe() {
  if (pythonCmd) return pythonCmd;
  for (const cmd of ['python3', 'python']) {
    if (spawnSync(cmd, ['-c', 'import sys'], { encoding: 'utf8' }).status === 0) return (pythonCmd = cmd);
  }
  return (pythonCmd = 'python3');
}

const LOAD = `
import importlib.util, json, pathlib
spec = importlib.util.spec_from_file_location('ponytail_hermes_plugin', '__init__.py')
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
class Ctx:
    def __init__(self): self.commands = {}
    def register_skill(self, name, path): pass
    def register_hook(self, name, handler): pass
    def register_command(self, name, handler, description='', args_hint=''): self.commands[name] = handler
ctx = Ctx()
mod.register(ctx)
`;

function python(script, env = {}) {
  const result = spawnSync(pythonExe(), ['-c', LOAD + script], {
    cwd: root,
    env: { ...process.env, PONYTAIL_DEFAULT_MODE: '', ...env },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function configDir(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-hermes-default-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  return tmp;
}

test('Hermes saves the default without changing the live session mode', (t) => {
  const tmp = configDir(t);
  const data = python(String.raw`
live = ctx.commands['ponytail']('lite')
saved = ctx.commands['ponytail']('default  ultra')
status = ctx.commands['ponytail']('')
config = json.loads((mod._config_dir() / 'config.json').read_text(encoding='utf-8'))
print(json.dumps({'live': live, 'saved': saved, 'status': status, 'config': config, 'mode': mod._default_mode()}))
`, { XDG_CONFIG_HOME: tmp });
  assert.equal(data.live, 'Ponytail mode set to lite.');
  assert.equal(data.saved, 'Ponytail default set to ultra.');
  assert.equal(data.status, 'Ponytail mode: lite. Use `/ponytail lite|full|ultra|off`.');
  assert.deepEqual(data.config, { defaultMode: 'ultra' });
  assert.equal(data.mode, 'ultra');
});

test('Hermes keeps other settings and accepts a BOM-prefixed config, rejecting bad levels', (t) => {
  const tmp = configDir(t);
  fs.mkdirSync(path.join(tmp, 'ponytail'), { recursive: true });
  const file = path.join(tmp, 'ponytail', 'config.json');
  fs.writeFileSync(file, '\uFEFF' + JSON.stringify({ defaultMode: 'full', theme: 'café' }));
  const data = python(String.raw`
bad = [ctx.commands['ponytail'](arg) for arg in ('default review', 'default', 'default lite extra')]
saved = ctx.commands['ponytail']('default lite')
print(json.dumps({'bad': bad, 'saved': saved, 'mode': mod._default_mode()}))
`, { XDG_CONFIG_HOME: tmp });
  assert.deepEqual(data.bad, [USAGE, USAGE, USAGE]);
  assert.equal(data.saved, 'Ponytail default set to lite.');
  assert.equal(data.mode, 'lite');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { defaultMode: 'lite', theme: 'café' });
});

test('Hermes reports when PONYTAIL_DEFAULT_MODE overrides the saved default', (t) => {
  const tmp = configDir(t);
  const data = python(String.raw`
saved = ctx.commands['ponytail']('default lite')
print(json.dumps({'saved': saved, 'mode': mod._default_mode()}))
`, { XDG_CONFIG_HOME: tmp, PONYTAIL_DEFAULT_MODE: 'full' });
  assert.equal(data.saved, 'Saved default lite, but PONYTAIL_DEFAULT_MODE keeps new sessions at full.');
  assert.equal(data.mode, 'full');
  const file = path.join(tmp, 'ponytail', 'config.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).defaultMode, 'lite');
});

test('Hermes leaves a malformed config.json byte-for-byte intact', (t) => {
  const tmp = configDir(t);
  fs.mkdirSync(path.join(tmp, 'ponytail'), { recursive: true });
  const file = path.join(tmp, 'ponytail', 'config.json');
  for (const broken of ['{ "defaultMode": "full"', '[]', '']) {
    fs.writeFileSync(file, broken);
    const data = python(String.raw`
print(json.dumps({'message': ctx.commands['ponytail']('default lite')}))
`, { XDG_CONFIG_HOME: tmp });
    assert.match(data.message, /^Ponytail default not saved\. config\.json must contain a valid JSON object/);
    assert.equal(fs.readFileSync(file, 'utf8'), broken);
  }
});
