#!/usr/bin/env node
// ponytail — Claude Code SubagentStart hook
//
// SessionStart context is parent-thread only and never reaches subagents, so
// without this every Task-spawned agent runs ponytail-unaware (issue #252).
// When ponytail mode is active, inject the same ruleset into each subagent.
//
// Scoping (opt-in, issue #506): set PONYTAIL_SUBAGENT_MATCHER to a regex and
// the ruleset is injected only into subagents whose agent_type matches. The
// regex is unanchored and case-insensitive — "explore|general" matches either,
// "^general$" is exact. Unset means inject into every subagent, as before.

const fs = require('fs');
const { getPonytailInstructions } = require('./ponytail-instructions');
const { isAntigravity, readMode, writeHookOutput } = require('./ponytail-runtime');
const vm = require('vm');

const mode = readMode();

// KEEP: Antigravity PreToolUse denies tool calls on empty stdout/{}, so always emit decision:allow.
function writeAgyPreToolUse(overwrite) {
  try {
    const out = overwrite ? { decision: 'allow', overwrite } : { decision: 'allow' };
    fs.writeSync(1, JSON.stringify(out));
  } catch (e) {
    // Silent fail — stdout closed/EPIPE at hook exit must not surface as a hook failure.
  }
}

// Absent flag or off → ponytail isn't active; inject nothing.
if (!mode || mode === 'off') {
  if (isAntigravity) writeAgyPreToolUse();
  process.exit(0);
}

function inject() {
  try {
    writeHookOutput('SubagentStart', mode, getPonytailInstructions(mode));
  } catch (e) {
    // Silent fail — a stdout error at hook exit must not surface as a hook failure.
  }
}

// A bad regex must never crash the hook; treat it as "no matcher" and inject.
let matcherRe = null;
try {
  if (process.env.PONYTAIL_SUBAGENT_MATCHER) {
    matcherRe = new RegExp(process.env.PONYTAIL_SUBAGENT_MATCHER, 'i');
  }
} catch (e) {
  matcherRe = null;
}

// No matcher → keep the original synchronous, stdin-independent path. On Windows
// the PowerShell `if {}` wrapper can swallow the piped JSON so stdin 'end' never
// fires (#443); the default path must not wait on stdin or it would stall every
// subagent spawn. Antigravity PreToolUse must always read stdin to inspect toolCall.args.
if (!matcherRe && !isAntigravity) {
  inject();
  process.exit(0);
}

// Matcher set → read agent_type from stdin and skip only on a definite
// mismatch. Missing/unparseable agent_type, a stdin error, or the timeout all
// fail open (inject), so scoping never silently drops the persona.
let input = '';
let done = false;

function matchesSubagent(name) {
  if (!matcherRe || !name) return true;
  try {
    return vm.runInNewContext('re.test(s)', { re: matcherRe, s: name }, { timeout: 100 });
  } catch (e) {
    return true;
  }
}

function finish() {
  if (done) return;
  done = true;

  let payload = {};
  try {
    // Strip UTF-8 BOM some shells prepend when piping (breaks JSON.parse)
    payload = JSON.parse(input.replace(/^\uFEFF/, '')) || {};
  } catch (e) {
    // Unparseable payload — fall through and inject to be safe.
  }

  if (isAntigravity) {
    // KEEP: Antigravity /swarm worker sessions skip SessionStart hooks; inject via PreToolUse overwrite on swarm{action:"add"} brief.
    const call = payload.toolCall || {};
    const args = (call.args && typeof call.args === 'object') ? call.args : {};
    const name = String(args.name || '').trim();
    const brief = typeof args.brief === 'string' ? args.brief : '';
    const isBookkeepingWorker = /^(?:monitor|narrator)(?:-\d+)?$/i.test(name);
    const shouldInject = (!call.name || call.name === 'swarm') &&
      args.action === 'add' &&
      brief.trim() !== '' &&
      !(typeof args.fork === 'string' && args.fork.trim()) &&
      !isBookkeepingWorker &&
      !brief.includes('PONYTAIL MODE ACTIVE') &&
      matchesSubagent(name);
    writeAgyPreToolUse(shouldInject ? { brief: brief + '\n\n' + getPonytailInstructions(mode) } : null);
    return;
  }

  const agentType = String(payload.agent_type || '').trim();
  if (!matchesSubagent(agentType)) {
    process.exit(0);
  }
  inject();
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
// Exit on 'end' (not just finish()) so the ref'd fallback timer below can't
// add its full 1000ms to the normal fast path.
process.stdin.on('end', () => { finish(); process.exit(0); });
// Never block the session (#443): recover on stdin error or a short fallback.
// The fallback stays ref'd: on Windows a stuck ref'd stdin keeps the loop
// alive and an unref'd timer is never scheduled, so the hook hung to the
// external watchdog instead of exiting at 1s (#790).
process.stdin.on('error', () => { finish(); process.exit(0); });
setTimeout(() => { finish(); process.exit(0); }, 1000);
