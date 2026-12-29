#!/usr/bin/env node
// ponytail — reads Codex rollout transcripts so the band can record Codex sessions next to
// Claude ones. Codex writes one JSONL per session under $CODEX_HOME/sessions/<yyyy>/<mm>/<dd>/.
// Cost is left unknown on purpose: Codex token prices depend on the user's plan, and a guessed
// figure would be summed into the board's dollar total with no way to tell it from a real one.

const fs = require('fs');
const os = require('os');
const path = require('path');

function codexDir() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

// Codex injects this block as the first user message of every session; the prompt follows it.
const INJECTED = '<environment_context>';

const at = ts => {
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
};

const text = content => (Array.isArray(content) ? content : [])
  .map(part => (part && typeof part.text === 'string' ? part.text : ''))
  .join('');

// One session, or null when the file carries no session_meta to anchor it.
function readRollout(file) {
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch (e) { return null; }
  const s = { id: '', startedMs: null, cwd: '', model: '', name: '', turns: 0, agentMs: 0, tokens: 0, output: 0 };
  for (const line of lines) {
    if (!line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch (e) { continue; }
    const payload = record.payload || {};
    switch (record.type) {
      case 'session_meta':
        s.id = payload.session_id || s.id;
        s.startedMs = s.startedMs ?? at(record.timestamp);
        break;
      case 'turn_context':
        s.cwd = s.cwd || payload.cwd || '';
        s.model = s.model || payload.model || '';
        break;
      case 'event_msg':
        // A subagent turn carries a parent; counting only root turns matches the band's "turns".
        if (payload.type === 'task_started' && !(payload.turn_attribution || {}).parent_turn_id) s.turns++;
        // Codex measures the turn itself, so the band needs no idle rule here.
        // Subagent turns count here on purpose: agentMs is total agent time, so parallel subagents can exceed wall-clock.
        if (payload.type === 'task_complete') s.agentMs += payload.duration_ms || 0;
        break;
      case 'token_usage_record': {
        // Cumulative per thread, and a resumed thread restates it, so the last word is the largest.
        const usage = payload.thread_token_usage || {};
        s.tokens = Math.max(s.tokens, usage.total_tokens || 0);
        s.output = Math.max(s.output, usage.output_tokens || 0);
        break;
      }
      case 'response_item': {
        if (s.name || payload.type !== 'message' || payload.role !== 'user') break;
        const body = text(payload.content).trim();
        if (body && !body.startsWith(INJECTED)) s.name = body.split('\n')[0].slice(0, 60);
        break;
      }
    }
  }
  return s.id && s.startedMs !== null ? s : null;
}

function rollouts(dir) {
  const out = [];
  const walk = root => {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { return; }
    for (const entry of entries) {
      const p = path.join(root, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) out.push(p);
    }
  };
  walk(path.join(dir, 'sessions'));
  return out.sort();
}

// Every Codex session on disk, oldest first. The caller filters and writes the ledger rows.
function codexSessions(dir = codexDir()) {
  const sessions = [];
  for (const file of rollouts(dir)) {
    const s = readRollout(file);
    if (s && s.turns > 0) sessions.push(s);
  }
  return sessions.sort((a, b) => a.startedMs - b.startedMs);
}

module.exports = { codexDir, codexSessions, readRollout };
