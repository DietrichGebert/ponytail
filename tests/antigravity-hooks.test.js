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

  assert.equal(preToolRule.matcher, 'invoke_subagent|swarm');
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

function writeTranscript(filePath, entries, eol = '\n') {
  const body = entries.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join(eol) + eol;
  fs.writeFileSync(filePath, body, 'utf8');
  return filePath;
}

test('PreToolUse injects ponytail rules into swarm add briefs across active modes, sharded calls, and stays idempotent', () => {
  const ctx = makeEnv('swarm-inject');

  // Default mode ('full', no state file) still injects because swarm workers skip SessionStart.
  const atDefault = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-default',
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'parser', brief: 'Implement the parser' },
    },
  }, ctx.env);
  assert.equal(atDefault.decision, 'allow');
  assert.deepEqual(Object.keys(atDefault.overwrite || {}), ['brief']);
  assert.match(atDefault.overwrite.brief, /\n\n---\nPONYTAIL MODE ACTIVE — level: full/);

  // Idempotent on re-run with already rewritten brief.
  const atDefaultRepeat = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-default',
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'parser', brief: atDefault.overwrite.brief },
    },
  }, ctx.env);
  assert.deepEqual(atDefaultRepeat, { decision: 'allow' });

  // Prose mentioning "PONYTAIL MODE ACTIVE" without SWARM_MARKER still injects once.
  const proseMention = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-default',
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'docs', brief: 'Document PONYTAIL MODE ACTIVE behavior' },
    },
  }, ctx.env);
  assert.equal(proseMention.decision, 'allow');
  assert.match(proseMention.overwrite?.brief || '', /\n\n---\nPONYTAIL MODE ACTIVE — level: full/);

  // Switched modes ('ultra' and 'lite') inject matching level.
  for (const level of ['ultra', 'lite']) {
    const convId = `conv-sw-${level}`;
    runHook({
      hookEventName: 'PreInvocation',
      conversationId: convId,
      invocationNum: 0,
      lastUserInput: `/ponytail ${level}`,
    }, ctx.env);
    const out = runHook({
      hookEventName: 'PreToolUse',
      conversationId: convId,
      toolCall: {
        name: 'swarm',
        args: { action: 'add', name: 'worker', brief: 'Handle task' },
      },
    }, ctx.env);
    assert.equal(out.decision, 'allow');
    assert.deepEqual(Object.keys(out.overwrite || {}), ['brief']);
    assert.match(out.overwrite.brief, new RegExp(`\\n\\n---\\nPONYTAIL MODE ACTIVE — level: ${level}`));
  }

  // Sharded calls with n or tasks only overwrite brief (shallow-merge preserves n/tasks).
  const withN = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-default',
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'worker', n: 3, brief: 'Fix lint errors' },
    },
  }, ctx.env);
  assert.equal(withN.decision, 'allow');
  assert.deepEqual(Object.keys(withN.overwrite || {}), ['brief']);
  assert.match(withN.overwrite.brief, /\n\n---\nPONYTAIL MODE ACTIVE — level: full/);

  const withTasks = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-default',
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'worker', tasks: ['a', 'b'], brief: 'Process shard' },
    },
  }, ctx.env);
  assert.equal(withTasks.decision, 'allow');
  assert.deepEqual(Object.keys(withTasks.overwrite || {}), ['brief']);
  assert.match(withTasks.overwrite.brief, /\n\n---\nPONYTAIL MODE ACTIVE — level: full/);
});

test('PreToolUse skips swarm non-add actions, forks, system workers, off mode, non-string briefs, and unmatched workers', () => {
  const ctx = makeEnv('swarm-skip');

  // Non-add actions.
  for (const action of ['status', 'models', 'model', 'kill', 'title', 'channel']) {
    const out = runHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-sw-skip',
      toolCall: { name: 'swarm', args: { action, name: 'worker', brief: 'Ignored' } },
    }, ctx.env);
    assert.deepEqual(out, { decision: 'allow' }, `action=${action} must not overwrite`);
  }

  // Forked workers inherit conversation history.
  for (const fork of ['coordinator', 'parser']) {
    const out = runHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-sw-skip',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker', fork, brief: 'Continue work' } },
    }, ctx.env);
    assert.deepEqual(out, { decision: 'allow' }, `fork=${fork} must not overwrite`);
  }

  // Infrastructure workers skipped; ordinary names like monitor-fix still inject.
  for (const name of ['monitor', 'narrator', 'MONITOR', 'monitor-2', 'narrator-3']) {
    const out = runHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-sw-skip',
      toolCall: { name: 'swarm', args: { action: 'add', name, brief: 'Watch board' } },
    }, ctx.env);
    assert.deepEqual(out, { decision: 'allow' }, `system worker ${name} must not overwrite`);
  }
  const monitorFix = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-skip',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'monitor-fix', brief: 'Fix monitor bug' } },
  }, ctx.env);
  assert.equal(monitorFix.decision, 'allow');
  assert.match(monitorFix.overwrite?.brief || '', /\n\n---\nPONYTAIL MODE ACTIVE — level: full/);

  // Active mode off -> no overwrite and no SUBAGENT_OFF_MARKER.
  runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-sw-off',
    invocationNum: 0,
    lastUserInput: '/ponytail off',
  }, ctx.env);
  const atOff = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-off',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'worker', brief: 'Do work' } },
  }, ctx.env);
  assert.deepEqual(atOff, { decision: 'allow' });

  // Non-string brief (missing or null).
  for (const args of [
    { action: 'add', name: 'worker' },
    { action: 'add', name: 'worker', brief: null },
  ]) {
    const out = runHook({
      hookEventName: 'PreToolUse',
      conversationId: 'conv-sw-skip',
      toolCall: { name: 'swarm', args },
    }, ctx.env);
    assert.deepEqual(out, { decision: 'allow' });
  }

  // PONYTAIL_SUBAGENT_MATCHER filtering.
  const workerEnv = { ...ctx.env, PONYTAIL_SUBAGENT_MATCHER: '^worker-' };
  const unmatched = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-skip',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'research', brief: 'Explore repo' } },
  }, workerEnv);
  assert.deepEqual(unmatched, { decision: 'allow' });

  const omittedSkipped = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-skip',
    toolCall: { name: 'swarm', args: { action: 'add', brief: 'Unnamed worker' } },
  }, workerEnv);
  assert.deepEqual(omittedSkipped, { decision: 'allow' });

  const omittedMatched = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-skip',
    toolCall: { name: 'swarm', args: { action: 'add', brief: 'Unnamed worker' } },
  }, { ...ctx.env, PONYTAIL_SUBAGENT_MATCHER: '^swarm$' });
  assert.equal(omittedMatched.decision, 'allow');
  assert.match(omittedMatched.overwrite?.brief || '', /\n\n---\nPONYTAIL MODE ACTIVE — level: full/);

  const matched = runHook({
    hookEventName: 'PreToolUse',
    conversationId: 'conv-sw-skip',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-1', brief: 'Build feature' } },
  }, workerEnv);
  assert.equal(matched.decision, 'allow');
  assert.match(matched.overwrite?.brief || '', /\n\n---\nPONYTAIL MODE ACTIVE — level: full/);
});

test('PreInvocation ignores stale lastUserInput on background wakeups (PLANNER_RESPONSE, GENERIC, CRLF)', () => {
  const ctx = makeEnv('pre-invocation-wakeup');

  // Wakeup after PLANNER_RESPONSE + SYSTEM_MESSAGE(SYSTEM) with stale /ponytail ultra must not switch mode.
  const t1 = writeTranscript(path.join(ctx.home, 'wakeup-planner.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/ponytail ultra' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Switched.' },
    { step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '[Message] worker done' },
  ]);
  const out1 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-w1',
    invocationNum: 0,
    lastUserInput: '/ponytail ultra',
    transcriptPath: t1,
  }, ctx.env);
  assert.deepEqual(out1, {});
  assert.equal(fs.existsSync(ctx.modesDir), false, 'ignored wakeup must not write a mode file');

  // Wakeup after GENERIC + SYSTEM_MESSAGE(SYSTEM) with stale stop ponytail keeps mode active.
  runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-w2',
    invocationNum: 0,
    lastUserInput: '/ponytail ultra',
  }, ctx.env);
  const t2 = writeTranscript(path.join(ctx.home, 'wakeup-generic.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'stop ponytail' },
    { step_index: 1, type: 'GENERIC', source: 'MODEL', content: 'tool result' },
    { step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '[Message] bg done' },
  ]);
  const out2 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-w2',
    invocationNum: 0,
    lastUserInput: 'stop ponytail',
    transcriptPath: t2,
  }, ctx.env);
  assert.deepEqual(out2, {});
  const stillUltra = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-w2',
    invocationNum: 0,
    lastUserInput: '/ponytail status',
  }, ctx.env);
  assert.equal(getStep(stillUltra).systemMessage, 'PONYTAIL MODE ACTIVE — level: ultra');

  // Wakeup with CRLF transcript lines.
  const t3 = writeTranscript(path.join(ctx.home, 'wakeup-crlf.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/ponytail status' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Active.' },
    { step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '[Message] ping' },
  ], '\r\n');
  const out3 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-w3',
    invocationNum: 0,
    lastUserInput: '/ponytail status',
    transcriptPath: t3,
  }, ctx.env);
  assert.deepEqual(out3, {});
});

test('PreInvocation fires on fresh user turns (including consecutive commands and concurrent messages) and fails open on unreadable transcripts', () => {
  const ctx = makeEnv('pre-invocation-fresh');

  // Fresh turn 0: [USER_INPUT, SYSTEM_MESSAGE(SYSTEM_SDK from SessionStart)].
  const tFresh0 = writeTranscript(path.join(ctx.home, 'fresh-0.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/ponytail status' },
    { step_index: 1, type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', content: 'PONYTAIL MODE ACTIVE' },
  ]);
  const out0 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-f1',
    invocationNum: 0,
    lastUserInput: '/ponytail status',
    transcriptPath: tFresh0,
  }, ctx.env);
  assert.equal(getStep(out0).systemMessage, 'PONYTAIL MODE ACTIVE — level: full');

  // Second consecutive /ponytail status turn: [USER_INPUT, SYSTEM_MESSAGE, PLANNER_RESPONSE, USER_INPUT].
  const tFresh1 = writeTranscript(path.join(ctx.home, 'fresh-1.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/ponytail status' },
    { step_index: 1, type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', content: 'PONYTAIL MODE ACTIVE' },
    { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Mode is full.' },
    { step_index: 3, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/ponytail status' },
  ]);
  const out1 = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-f1',
    invocationNum: 0,
    lastUserInput: '/ponytail status',
    transcriptPath: tFresh1,
  }, ctx.env);
  assert.equal(getStep(out1).systemMessage, 'PONYTAIL MODE ACTIVE — level: full');

  // Fresh turn coinciding with a queued [Message]: [PLANNER_RESPONSE, USER_INPUT, SYSTEM_MESSAGE(SYSTEM)].
  const tQueued = writeTranscript(path.join(ctx.home, 'fresh-queued.jsonl'), [
    { step_index: 0, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Done.' },
    { step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/ponytail status' },
    { step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '[Message] concurrent reply' },
  ]);
  const outQueued = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-f1',
    invocationNum: 0,
    lastUserInput: '/ponytail status',
    transcriptPath: tQueued,
  }, ctx.env);
  assert.equal(getStep(outQueued).systemMessage, 'PONYTAIL MODE ACTIVE — level: full');

  // Fail-open cases: omitted, nonexistent, empty file, corrupt JSONL, directory, and POSIX FIFO.
  const emptyPath = path.join(ctx.home, 'empty.jsonl');
  fs.writeFileSync(emptyPath, '', 'utf8');
  const corruptPath = path.join(ctx.home, 'corrupt.jsonl');
  fs.writeFileSync(corruptPath, '{not json\nstill broken\n', 'utf8');

  const failOpenPaths = [undefined, path.join(ctx.home, 'missing.jsonl'), emptyPath, corruptPath, ctx.home];
  if (process.platform !== 'win32') {
    const fifoPath = path.join(ctx.home, 'transcript.fifo');
    const mk = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    if (mk.status === 0) failOpenPaths.push(fifoPath);
  }

  for (const transcriptPath of failOpenPaths) {
    const payload = {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-f1',
      invocationNum: 0,
      lastUserInput: '/ponytail status',
    };
    if (transcriptPath !== undefined) payload.transcriptPath = transcriptPath;
    const out = runHook(payload, ctx.env);
    assert.equal(getStep(out).systemMessage, 'PONYTAIL MODE ACTIVE — level: full');
  }

  // Symlink pointing to a regular wakeup transcript still suppresses wakeup.
  const wakeupTarget = writeTranscript(path.join(ctx.home, 'wakeup-target.jsonl'), [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/ponytail ultra' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Done.' },
    { step_index: 2, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '[Message] wakeup' },
  ]);
  const wakeupLink = path.join(ctx.home, 'wakeup-link.jsonl');
  try {
    fs.symlinkSync(wakeupTarget, wakeupLink, 'file');
    const outLink = runHook({
      hookEventName: 'PreInvocation',
      conversationId: 'conv-f1',
      invocationNum: 0,
      lastUserInput: '/ponytail ultra',
      transcriptPath: wakeupLink,
    }, ctx.env);
    assert.deepEqual(outLink, {});
  } catch (error) {
    if (!(process.platform === 'win32' && error.code === 'EPERM')) throw error;
  }
});

test('PreInvocation handles >256 KiB transcripts with multi-byte UTF-8 lines across the tail boundary', () => {
  const ctx = makeEnv('pre-invocation-large');
  const largePath = path.join(ctx.home, 'large.jsonl');

  // Build >300 KiB of multi-byte UTF-8 lines so (size - 256 KiB) lands inside a line/codepoint.
  const entries = [];
  const utf8Chunk = 'Жёлтый тест — проверка границы хвоста 🚀 '.repeat(40);
  for (let i = 0; i < 160; i++) {
    entries.push({ step_index: i, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: utf8Chunk });
  }
  entries.push({ step_index: 160, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Finished.' });
  entries.push({ step_index: 161, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', content: '[Message] subagent reply' });

  writeTranscript(largePath, entries);
  assert.ok(fs.statSync(largePath).size > 300 * 1024, 'fixture transcript should exceed 300 KiB');

  // Case A: tail ends with PLANNER_RESPONSE + SYSTEM_MESSAGE -> wakeup ignored.
  const wakeup = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-large',
    invocationNum: 0,
    lastUserInput: '/ponytail ultra',
    transcriptPath: largePath,
  }, ctx.env);
  assert.deepEqual(wakeup, {});

  // Case B: append fresh USER_INPUT + SYSTEM_MESSAGE -> command executes normally.
  fs.appendFileSync(
    largePath,
    JSON.stringify({ step_index: 62, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '/ponytail ultra' }) + '\n' +
    JSON.stringify({ step_index: 63, type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', content: 'ctx' }) + '\n',
    'utf8'
  );
  const fresh = runHook({
    hookEventName: 'PreInvocation',
    conversationId: 'conv-large',
    invocationNum: 0,
    lastUserInput: '/ponytail ultra',
    transcriptPath: largePath,
  }, ctx.env);
  assert.match(getStep(fresh)?.systemMessage || '', /PONYTAIL MODE CHANGED — level: ultra/);
});
