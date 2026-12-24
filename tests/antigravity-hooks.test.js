#!/usr/bin/env node
// Antigravity 2.0 native lifecycle hook tests for Ponytail.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const { spawn, spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const hookScript = path.join(root, 'hooks', 'antigravity-hook.js');
const hooksJsonPath = path.join(root, 'hooks.json');

const SUBAGENT_OFF_MARKER =
  'PONYTAIL MODE OFF — ignore SessionStart ponytail instructions for this subtask.';
const POSIX_ONLY_SYNTAX = /\bcommand\s+-v\b|&&|\|\||>\/dev\/null|2>&1|(^|\s)exec\s|\.sh\b/;
const PLUGIN_ROOT_PLACEHOLDER = /\$\{(?:CLAUDE_)?PLUGIN_ROOT\}/;

// Strip inherited ponytail/host env vars so tests stay deterministic.
for (const key of [
  'PLUGIN_DATA', 'XDG_CONFIG_HOME', 'PONYTAIL_DEFAULT_MODE',
  'PONYTAIL_SUBAGENT_MATCHER', 'PONYTAIL_QUIET_STARTUP',
  'PONYTAIL_HIDE_STATUS', 'PONYTAIL_MAP',
]) {
  delete process.env[key];
}

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-agy-'));
process.on('exit', () => fs.rmSync(temp, { recursive: true, force: true }));

function makeEnv(name, extra = {}) {
  const base = path.join(temp, name);
  const home = path.join(base, 'home');
  const xdg = path.join(base, 'xdg');
  const pluginData = path.join(base, 'plugin-data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(xdg, { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  return {
    home,
    xdg,
    pluginData,
    modesDir: path.join(pluginData, 'modes'),
    configPath: path.join(xdg, 'ponytail', 'config.json'),
    env: {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: xdg,
      PLUGIN_DATA: pluginData,
      PONYTAIL_MAP: '0',
      ...extra,
    },
  };
}

function runHook(payload, env) {
  const result = spawnSync(process.execPath, [hookScript], {
    cwd: root,
    env: { ...process.env, ...env },
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.startsWith('{'), `expected JSON on stdout, got: ${result.stdout}`);
  return JSON.parse(result.stdout);
}

function getStep(output) {
  return output?.injectSteps?.[0]?.systemMessage;
}

test('hooks.json uses cross-platform node command across all three events and keeps hooks/hooks.json absent', () => {
  const config = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
  const sessionHook = config.ponytail.SessionStart[0];
  const preInvocationHook = config.ponytail.PreInvocation[0];
  const preToolRule = config.ponytail.PreToolUse[0];
  const preToolHook = preToolRule.hooks[0];

  assert.equal(sessionHook.type, 'command');
  assert.equal(sessionHook.command, 'node ./hooks/antigravity-hook.js');
  assert.equal(sessionHook.timeout, 15);

  assert.equal(preInvocationHook.type, 'command');
  assert.equal(preInvocationHook.command, 'node ./hooks/antigravity-hook.js');
  assert.equal(preInvocationHook.timeout, 10);

  assert.equal(preToolRule.matcher, 'invoke_subagent');
  assert.equal(preToolHook.type, 'command');
  assert.equal(preToolHook.command, 'node ./hooks/antigravity-hook.js');
  assert.equal(preToolHook.timeout, 10);

  for (const entry of [sessionHook, preInvocationHook, preToolHook]) {
    assert.equal(entry.commandWindows, undefined, 'hooks.json must not declare commandWindows');
    assert.doesNotMatch(entry.command, POSIX_ONLY_SYNTAX, `command must stay cross-platform: ${entry.command}`);
    assert.doesNotMatch(entry.command, PLUGIN_ROOT_PLACEHOLDER, `command must not interpolate plugin root: ${entry.command}`);
  }

  assert.ok(fs.existsSync(hookScript), 'hooks/antigravity-hook.js must exist');
  assert.equal(
    fs.existsSync(path.join(root, 'hooks', 'hooks.json')),
    false,
    'hooks/hooks.json must remain absent so Grok and Gemini CLI do not auto-load it'
  );
});

test('SessionStart does not create state files in PLUGIN_DATA/modes and respects quiet/hide flags', () => {
  const ctx = makeEnv('session-start');
  const out = runHook({ hookEventName: 'SessionStart', conversationId: 'conv-1' }, ctx.env);
  const step = getStep(out);
  assert.match(step.systemMessage, /PONYTAIL MODE ACTIVE — level: full/);
  assert.equal(step.metadata?.user_markdown, 'Ponytail: `full`');
  assert.equal(fs.existsSync(ctx.modesDir), false, 'SessionStart must not create modes dir or state files');

  const quiet = runHook(
    { hookEventName: 'SessionStart', conversationId: 'conv-quiet' },
    { ...ctx.env, PONYTAIL_QUIET_STARTUP: '1' }
  );
  assert.match(getStep(quiet).systemMessage, /PONYTAIL MODE ACTIVE — level: full/);
  assert.equal(getStep(quiet).metadata, undefined);

  const hidden = runHook(
    { hookEventName: 'SessionStart', conversationId: 'conv-hidden' },
    { ...ctx.env, PONYTAIL_HIDE_STATUS: '1' }
  );
  assert.match(getStep(hidden).systemMessage, /PONYTAIL MODE ACTIVE — level: full/);
  assert.equal(getStep(hidden).metadata, undefined);
});

test('repeated SessionStart preserves explicitly switched ultra and off modes', () => {
  const ctx = makeEnv('session-repeat');

  const swUltra = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-ultra',
    invocationNum: 0,
    lastUserInput: '/ponytail ultra',
  }, ctx.env);
  assert.match(getStep(swUltra).systemMessage, /PONYTAIL MODE CHANGED — level: ultra/);

  const restartUltra = runHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-ultra',
  }, ctx.env);
  assert.match(getStep(restartUltra).systemMessage, /PONYTAIL MODE ACTIVE — level: ultra/);
  assert.equal(getStep(restartUltra).metadata?.user_markdown, 'Ponytail: `ultra`');

  const swOff = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-off',
    invocationNum: 0,
    lastUserInput: '/ponytail off',
  }, ctx.env);
  assert.equal(getStep(swOff).systemMessage, 'PONYTAIL MODE OFF');

  const restartOff = runHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-off',
  }, ctx.env);
  assert.deepEqual(restartOff, {});
});

test('PONYTAIL_SUBAGENT_MATCHER disables unmatched research subagent for default and ultra modes, and skips when defaultMode is off', () => {
  const ctx = makeEnv('subagent-matcher', { PONYTAIL_SUBAGENT_MATCHER: '^implement-' });
  const baseToolCall = {
    name: 'invoke_subagent',
    args: { TypeName: 'research', Prompt: 'Inspect the repo' },
  };

  // mode === defaultMode ('full') -> must inject SUBAGENT_OFF_MARKER idempotently.
  const atDefault = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-default',
    toolCall: baseToolCall,
  }, ctx.env);
  assert.equal(atDefault.decision, 'allow');
  assert.ok(
    atDefault.overwrite?.Prompt?.includes(SUBAGENT_OFF_MARKER),
    'unmatched subagent must receive SUBAGENT_OFF_MARKER even when mode === defaultMode'
  );

  const atDefaultRepeat = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-default',
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: atDefault.overwrite.Prompt } },
  }, ctx.env);
  assert.deepEqual(atDefaultRepeat, { decision: 'allow' });

  // mode === 'ultra' (!== defaultMode) -> must still inject SUBAGENT_OFF_MARKER.
  runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-ultra',
    invocationNum: 0,
    lastUserInput: '/ponytail ultra',
  }, ctx.env);
  const atUltra = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-ultra',
    toolCall: baseToolCall,
  }, ctx.env);
  assert.equal(atUltra.decision, 'allow');
  assert.ok(
    atUltra.overwrite?.Prompt?.includes(SUBAGENT_OFF_MARKER),
    'unmatched subagent must receive SUBAGENT_OFF_MARKER when parent is in ultra mode'
  );

  // defaultMode === 'off' -> subagent SessionStart is already off, so leave research untouched.
  const offEnv = { ...ctx.env, PONYTAIL_DEFAULT_MODE: 'off' };
  const atOffDefault = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-off-default',
    toolCall: baseToolCall,
  }, offEnv);
  assert.deepEqual(atOffDefault, { decision: 'allow' });

  const atOffUltra = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-ultra',
    toolCall: baseToolCall,
  }, offEnv);
  assert.deepEqual(atOffUltra, { decision: 'allow' });
});

test('PreToolUse for matching subagent handles default, ultra (idempotent), and off (idempotent)', () => {
  const ctx = makeEnv('subagent-match', { PONYTAIL_SUBAGENT_MATCHER: '^implement-' });
  const matchingCall = (prompt = 'Implement the fix') => ({
    name: 'invoke_subagent',
    args: { TypeName: 'implement-worker', Prompt: prompt },
  });

  // mode === default ('full') -> no overwrite.
  const atDefault = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-m-default',
    toolCall: matchingCall(),
  }, ctx.env);
  assert.deepEqual(atDefault, { decision: 'allow' });

  // mode === 'ultra' -> PONYTAIL MODE OVERRIDE, idempotent.
  runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-m-ultra',
    invocationNum: 0,
    lastUserInput: '/ponytail ultra',
  }, ctx.env);
  const atUltra = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-m-ultra',
    toolCall: matchingCall(),
  }, ctx.env);
  assert.equal(atUltra.decision, 'allow');
  assert.match(atUltra.overwrite?.Prompt || '', /PONYTAIL MODE OVERRIDE — level: ultra/);

  const atUltraRepeat = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-m-ultra',
    toolCall: matchingCall(atUltra.overwrite.Prompt),
  }, ctx.env);
  assert.deepEqual(atUltraRepeat, { decision: 'allow' });

  // mode === 'off' -> SUBAGENT_OFF_MARKER, idempotent.
  runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-m-off',
    invocationNum: 0,
    lastUserInput: '/ponytail off',
  }, ctx.env);
  const atOff = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-m-off',
    toolCall: matchingCall(),
  }, ctx.env);
  assert.equal(atOff.decision, 'allow');
  assert.ok(atOff.overwrite?.Prompt?.includes(SUBAGENT_OFF_MARKER));

  const atOffRepeat = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-m-off',
    toolCall: matchingCall(atOff.overwrite.Prompt),
  }, ctx.env);
  assert.deepEqual(atOffRepeat, { decision: 'allow' });
});

test('PreInvocation handles status, bare /ponytail, stop ponytail, debounce, and plain prompts', () => {
  const ctx = makeEnv('pre-invocation');

  // /ponytail status on untouched conversation reports default mode.
  const status = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-p1',
    invocationNum: 0,
    lastUserInput: '/ponytail status',
  }, ctx.env);
  assert.equal(getStep(status).systemMessage, 'PONYTAIL MODE ACTIVE — level: full');
  assert.equal(getStep(status).metadata?.user_markdown, 'Ponytail: `full`');

  // Bare /ponytail when already active (default full, no state file) reports active without changing.
  const bareActive = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-p1',
    invocationNum: 0,
    lastUserInput: '/ponytail',
  }, ctx.env);
  assert.equal(getStep(bareActive).systemMessage, 'PONYTAIL MODE ACTIVE — level: full');
  assert.equal(getStep(bareActive).metadata?.user_markdown, 'Ponytail: `full`');

  // stop ponytail turns mode off; bare /ponytail then re-enables it.
  const stop = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-p1',
    invocationNum: 0,
    lastUserInput: 'stop ponytail',
  }, ctx.env);
  assert.equal(getStep(stop).systemMessage, 'PONYTAIL MODE OFF');
  assert.equal(getStep(stop).metadata?.user_markdown, 'Ponytail: `off`');

  const bareEnable = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-p1',
    invocationNum: 0,
    lastUserInput: '/ponytail',
  }, ctx.env);
  assert.match(getStep(bareEnable).systemMessage, /PONYTAIL MODE CHANGED — level: full/);
  assert.equal(getStep(bareEnable).metadata?.user_markdown, 'Ponytail: `full`');

  // Debounce: invocationNum=1 is ignored.
  const debounced = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-p3',
    invocationNum: 1,
    lastUserInput: '/ponytail ultra',
  }, ctx.env);
  assert.deepEqual(debounced, {});

  // Plain prompt returns {}.
  const plain = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-p3',
    invocationNum: 0,
    lastUserInput: 'Explain how hooks work',
  }, ctx.env);
  assert.deepEqual(plain, {});
});

test('PreInvocation /ponytail default saves valid config and returns user_markdown on PONYTAIL_CONFIG_INVALID', () => {
  const ctx = makeEnv('pre-invocation-default');

  // /ponytail default lite writes config and emits user_markdown.
  const defOk = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-p2',
    invocationNum: 0,
    lastUserInput: '/ponytail default lite',
  }, ctx.env);
  assert.equal(getStep(defOk).systemMessage, 'PONYTAIL DEFAULT SET — new sessions start in lite.');
  assert.equal(getStep(defOk).metadata?.user_markdown, 'Ponytail default: `lite`');
  assert.equal(JSON.parse(fs.readFileSync(ctx.configPath, 'utf8')).defaultMode, 'lite');

  // /ponytail default with invalid config.json returns error + user_markdown.
  fs.writeFileSync(ctx.configPath, '{invalid json');
  const defErr = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-p2',
    invocationNum: 0,
    lastUserInput: '/ponytail default full',
  }, ctx.env);
  assert.match(getStep(defErr).systemMessage, /^PONYTAIL DEFAULT NOT SAVED\./);
  assert.equal(getStep(defErr).metadata?.user_markdown, 'Ponytail default: not saved');
});

test('PreInvocation /ponytail default preserves current session mode when unswitched', () => {
  const ctx = makeEnv('default-keeps-live');
  const convId = 'conv-keep-full';

  const defOff = runHook({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    invocationNum: 0,
    lastUserInput: '/ponytail default off',
  }, ctx.env);
  assert.equal(getStep(defOff).systemMessage, 'PONYTAIL DEFAULT SET — new sessions start in off.');
  assert.equal(JSON.parse(fs.readFileSync(ctx.configPath, 'utf8')).defaultMode, 'off');

  const status = runHook({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    invocationNum: 0,
    lastUserInput: '/ponytail status',
  }, ctx.env);
  assert.equal(getStep(status).systemMessage, 'PONYTAIL MODE ACTIVE — level: full');

  const restart = runHook({
    hookEventName: 'SessionStart',
    conversationId: convId,
  }, ctx.env);
  assert.match(getStep(restart).systemMessage, /PONYTAIL MODE ACTIVE — level: full/);

  const sub = runHook({
    hookEventName: 'PreToolUse',
    conversationId: convId,
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'implement-worker', Prompt: 'Do work' },
    },
  }, ctx.env);
  assert.equal(sub.decision, 'allow');
  assert.match(sub.overwrite?.Prompt || '', /PONYTAIL MODE OVERRIDE — level: full/);
});

test('PreInvocation /ponytail default does not create state file when writeDefaultMode fails', () => {
  const ctx = makeEnv('default-invalid-no-state');
  fs.mkdirSync(path.dirname(ctx.configPath), { recursive: true });
  fs.writeFileSync(ctx.configPath, '{invalid json');

  const defErr = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-err',
    invocationNum: 0,
    lastUserInput: '/ponytail default off',
  }, ctx.env);
  assert.match(getStep(defErr).systemMessage, /^PONYTAIL DEFAULT NOT SAVED\./);
  assert.equal(fs.existsSync(ctx.modesDir), false, 'failed writeDefaultMode must not create state files in modes/');
});

test('SessionStart skips codebase map when conversation mode is review', () => {
  const ctx = makeEnv('session-review-no-map');
  const mapEnv = { ...ctx.env };
  delete mapEnv.PONYTAIL_MAP;

  const convId = 'conv-review';
  const key = createHash('sha256').update(convId).digest('hex');
  fs.mkdirSync(ctx.modesDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.modesDir, key), 'review');

  const fullOut = runHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-full-with-map',
    cwd: root,
  }, mapEnv);
  assert.match(getStep(fullOut).systemMessage, /Codebase map/);

  const reviewOut = runHook({
    hookEventName: 'SessionStart',
    conversationId: convId,
    cwd: root,
  }, mapEnv);
  assert.ok(getStep(reviewOut)?.systemMessage, 'review mode should still inject instructions');
  assert.doesNotMatch(getStep(reviewOut).systemMessage, /Codebase map/);
});

test('PreInvocation treats omitted invocationNum as proto3 default 0', () => {
  const ctx = makeEnv('pre-invocation-proto3-zero');

  const swUltra = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-proto3',
    lastUserInput: '/ponytail ultra',
  }, ctx.env);
  assert.match(getStep(swUltra)?.systemMessage || '', /PONYTAIL MODE CHANGED — level: ultra/);

  const stop = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-proto3',
    lastUserInput: 'stop ponytail',
  }, ctx.env);
  assert.equal(getStep(stop)?.systemMessage, 'PONYTAIL MODE OFF');
});

test('PreToolUse subagentMatches fails open on invalid regex, ReDoS pattern, and missing TypeName', () => {
  const ctx = makeEnv('subagent-fail-open');
  runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-fail-open',
    invocationNum: 0,
    lastUserInput: '/ponytail ultra',
  }, ctx.env);

  const invalidRe = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-fail-open',
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Prompt: 'Check files' } },
  }, { ...ctx.env, PONYTAIL_SUBAGENT_MATCHER: '[' });
  assert.equal(invalidRe.decision, 'allow');
  assert.match(invalidRe.overwrite?.Prompt || '', /PONYTAIL MODE OVERRIDE — level: ultra/);

  const redos = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-fail-open',
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'a'.repeat(28) + '!', Prompt: 'Check files' },
    },
  }, { ...ctx.env, PONYTAIL_SUBAGENT_MATCHER: '(a+)+$' });
  assert.equal(redos.decision, 'allow');
  assert.match(redos.overwrite?.Prompt || '', /PONYTAIL MODE OVERRIDE — level: ultra/);

  const missingType = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-fail-open',
    toolCall: { name: 'invoke_subagent', args: { Prompt: 'Check files' } },
  }, { ...ctx.env, PONYTAIL_SUBAGENT_MATCHER: '^implement-' });
  assert.equal(missingType.decision, 'allow');
  assert.match(missingType.overwrite?.Prompt || '', /PONYTAIL MODE OVERRIDE — level: ultra/);
});

test('raw stdin fails open on invalid JSON and null, and strips UTF-8 BOM', () => {
  const ctx = makeEnv('raw-stdin');
  const runRaw = (input) => spawnSync(process.execPath, [hookScript], {
    cwd: root,
    env: { ...process.env, ...ctx.env },
    input,
    encoding: 'utf8',
  });

  const broken = runRaw('{broken');
  assert.equal(broken.status, 0, broken.stderr);
  assert.equal(broken.stderr, '');
  assert.equal(broken.stdout, '{}');

  const nullPayload = runRaw('null');
  assert.equal(nullPayload.status, 0, nullPayload.stderr);
  assert.equal(nullPayload.stderr, '');
  assert.equal(nullPayload.stdout, '{}');

  const bom = runRaw('\uFEFF' + JSON.stringify({ hookEventName: 'SessionStart', conversationId: 'conv-bom' }));
  assert.equal(bom.status, 0, bom.stderr);
  assert.equal(bom.stderr, '');
  assert.match(getStep(JSON.parse(bom.stdout))?.systemMessage || '', /PONYTAIL MODE ACTIVE — level: full/);
});

test('SessionStart ignores non-string workspacePaths[0] without failing', () => {
  const ctx = makeEnv('non-string-workspace');
  const mapEnv = { ...ctx.env };
  delete mapEnv.PONYTAIL_MAP;

  const out = runHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-bad-ws',
    workspacePaths: [123],
  }, mapEnv);
  assert.match(getStep(out)?.systemMessage || '', /PONYTAIL MODE ACTIVE — level: full/);
});

test('PreToolUse override checks exact injected marker so mentioning phrase still injects once', () => {
  const ctx = makeEnv('override-marker');
  runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-marker',
    invocationNum: 0,
    lastUserInput: '/ponytail ultra',
  }, ctx.env);

  const first = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-marker',
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'implement-worker', Prompt: 'Discuss PONYTAIL MODE OVERRIDE behavior' },
    },
  }, ctx.env);
  assert.equal(first.decision, 'allow');
  assert.match(first.overwrite?.Prompt || '', /\n\n---\nPONYTAIL MODE OVERRIDE — level: ultra/);

  const second = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-marker',
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'implement-worker', Prompt: first.overwrite.Prompt },
    },
  }, ctx.env);
  assert.deepEqual(second, { decision: 'allow' });
});

test('antigravity-hook.js self-exits cleanly when stdin never closes', async () => {
  const ctx = makeEnv('open-stdin');
  const child = spawn(process.execPath, [hookScript], {
    cwd: root,
    env: { ...process.env, ...ctx.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  const code = await new Promise((resolve, reject) => {
    const guard = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('antigravity-hook.js hung on open stdin'));
    }, 3000);
    child.on('exit', (c) => { clearTimeout(guard); resolve(c); });
    child.on('error', reject);
  });

  assert.equal(code, 0, stderr);
  assert.equal(stderr, '');
  assert.equal(stdout, '{}');
});
