#!/usr/bin/env node
// ponytail — imports past Claude Code sessions into the band's task ledger, so the board can
// compare them: cost, agent time, tokens, turns, name and model. Started in the background by
// `/ponytail band import`; also runs by hand. Sessions already in the ledger are left alone.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { StringDecoder } = require('string_decoder');
const { getClaudeDir } = require('./ponytail-config');
const { atomicWrite, updateLedger, ledgerRows, rowKey, csvField, importUsageRef } = require('./band/ledger');

// The band's columns (CSV_HEADER in hooks/band/metrics.ts; a test keeps the two equal).
const CSV_HEADER = 'key,started,project,name,cost_usd,turns,agent_minutes,tokens_total,tokens_output,reuse_pct,reused,new,callers_open,tests,level,model,import_usage';

// USD per million tokens from https://platform.claude.com/docs/en/about-claude/pricing, checked
// 2026-10-17: [input, 5-minute cache write, 1-hour cache write, cache read, output]. Opus 5.5 and
// Fable 5.1 also match Claude Code's own totals in real transcripts. A model missing here, or a
// fast-mode reply, gets no estimate: an empty cost beats a guessed one.
const OPUS = [5, 6.25, 10, 0.5, 25];
const PRICES = {
  'claude-fable-5-1': [10, 12.5, 20, 0.25, 50],
  'claude-fable-5': [10, 12.5, 20, 1, 50],
  'claude-opus-5-5': [4, 5, 8, 0.2, 20],
  'claude-opus-5': OPUS,
  'claude-opus-4-8': OPUS,
  'claude-opus-4-7': OPUS,
  'claude-opus-4-6': OPUS,
  'claude-opus-4-5': OPUS,
  'claude-sonnet-5-5': [2, 2.5, 4, 0.1, 10],
  'claude-sonnet-5': [2, 2.5, 4, 0.2, 10],
  'claude-sonnet-4-6': [3, 3.75, 6, 0.3, 15],
  'claude-sonnet-4-5': [3, 3.75, 6, 0.3, 15],
  'claude-haiku-5-5': [0.1, 0.125, 0.2, 0.01, 0.5],
  'claude-haiku-4-5': [1, 1.25, 2, 0.1, 5],
};
// Haiku 5.5 bills a request whose prompt (input, cache reads and writes) is over 100,000 tokens higher.
const HAIKU_55_LONG = [0.5, 0.625, 1, 0.05, 2.5];
const WEB_SEARCH = 10 / 1000;
const IDLE_MS = 30 * 60000;
const modelId = m => m.replace(/\[.*\]$/, '').replace(/-\d{8}$/, '');

const splitTokens = cc => (cc?.ephemeral_5m_input_tokens || 0) + (cc?.ephemeral_1h_input_tokens || 0);
const cacheWrites = u => u.cache_creation_input_tokens || splitTokens(u.cache_creation);
const completeSplit = (cc, writes) => cc && (cc.ephemeral_5m_input_tokens !== undefined || cc.ephemeral_1h_input_tokens !== undefined)
  && splitTokens(cc) === writes;

// One reply's price from its usage, or null when the price is not known.
function replyCost(model, u) {
  let p = PRICES[modelId(model)];
  if (!p || u.speed === 'fast') return null;
  const cc = u.cache_creation;
  const writes = cacheWrites(u);
  const split = completeSplit(cc, writes);
  const w5 = split ? cc.ephemeral_5m_input_tokens || 0 : writes;
  const w1 = split ? cc.ephemeral_1h_input_tokens || 0 : 0;
  const input = u.input_tokens || 0;
  const read = u.cache_read_input_tokens || 0;
  if (modelId(model) === 'claude-haiku-5-5' && input + read + w5 + w1 > 100000) p = HAIKU_55_LONG;
  const searches = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  return (input * p[0] + w5 * p[1] + w1 * p[2] + read * p[3] + (u.output_tokens || 0) * p[4]) / 1e6 + searches * WEB_SEARCH;
}

const human = r => r.type === 'user' && (r.turnOrigin === 'human' || (r.origin && r.origin.kind === 'human'));
const hasOrigin = r => r.type === 'user' && Boolean(r.turnOrigin || r.origin?.kind);
const fromSdk = r => typeof r.entrypoint === 'string' && r.entrypoint.startsWith('sdk');
const promptText = r => {
  const c = r.message && r.message.content;
  const t = typeof c === 'string' ? c : Array.isArray(c) ? (c.find(b => b && b.type === 'text') || {}).text || '' : '';
  return t.trim();
};
const readableTitle = text => text && !text.startsWith('<') && !text.startsWith('/');
const ms = r => (r.timestamp ? Date.parse(r.timestamp) : NaN);
const toolResult = r => (r.toolResult !== undefined ? r.toolResult
  : Array.isArray(r.message && r.message.content) && r.message.content.some(b => b && b.type === 'tool_result'));

const startsTurn = r => r.type === 'user' && !r.isMeta && !toolResult(r);
const legacyTurn = r => startsTurn(r) && !r.isSidechain;
const legacyPrompt = r => legacyTurn(r) && !fromSdk(r);
const interactivePrompt = r => typeof r.entrypoint === 'string' && r.entrypoint !== '' && legacyPrompt(r);

// User origins take precedence. SDK evidence requires an explicit interactive entrypoint in older logs.
function promptRule(records, current = legacyPrompt) {
  if (current === human || records.some(hasOrigin)) return human;
  return current === interactivePrompt || records.some(fromSdk) ? interactivePrompt : legacyPrompt;
}

// Only what the numbers need from one record: a long session's transcript can pass 500 MB.
function slim(r) {
  const m = r.message || {};
  const timingIdentity = startsTurn(r) || (r.type === 'assistant' && !(reply(r) && m.id));
  const c = human(r) || (!hasOrigin(r) && legacyPrompt(r)) ? m.content : undefined;
  const text = typeof c === 'string' ? c.slice(0, 500)
    : Array.isArray(c) ? c.filter(b => b && b.type === 'text').slice(0, 1).map(b => ({ type: 'text', text: String(b.text).slice(0, 500) })) : undefined;
  return {
    type: r.type, uuid: timingIdentity ? r.uuid : undefined, agentId: r.agentId,
    timestamp: r.timestamp, turnOrigin: r.turnOrigin, origin: r.origin && { kind: r.origin.kind },
    isMeta: r.isMeta, isSidechain: r.isSidechain, entrypoint: r.entrypoint, toolResult: toolResult(r),
    sessionId: r.sessionId, customTitle: r.customTitle, totalCostUSD: r.totalCostUSD,
    message: { id: m.id, model: m.model, usage: m.usage, content: text },
  };
}

// A JSONL file line by line, so no transcript is too big to read (one string stops at 512 MB).
function readRecords(file, source) {
  const out = [];
  const take = line => {
    if (!line.startsWith('{')) return;
    try {
      const record = JSON.parse(line);
      if (source && !source.cwd && typeof record.cwd === 'string') source.cwd = record.cwd;
      out.push(slim(record));
    } catch (e) {}
  };
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1 << 20);
  const dec = new StringDecoder('utf8');
  let rest = '';
  try {
    // Fork timing may need a second pass. Read exactly the same bytes even if Claude appends more.
    const limit = source?.bytes ?? fs.fstatSync(fd).size;
    const hash = source && createHash('sha256');
    let bytes = 0;
    function anchor(end) {
      if (!(end > 0) || end > limit) return;
      const tail = Buffer.alloc(Math.min(end, 128));
      const n = fs.readSync(fd, tail, 0, tail.length, end - tail.length);
      if (n === tail.length && tail[n - 1] === 10) return createHash('sha256').update(tail).digest('hex');
    }
    const previous = source?.previous;
    if (Array.isArray(previous) && Number.isSafeInteger(previous[0]) && typeof previous[1] === 'string'
      && anchor(previous[0]) === previous[1]) bytes = previous[0];
    while (bytes < limit) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, limit - bytes), bytes);
      if (!n) break;
      bytes += n;
      if (hash) hash.update(buf.subarray(0, n));
      const parts = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = parts.pop();
      parts.forEach(take);
    }
    take(rest + dec.end());
    if (source) {
      const digest = hash.digest('hex');
      if (source.digest && source.digest !== digest) throw new Error(`Transcript changed during import: ${file}`);
      if ('previous' in source) {
        const tag = anchor(bytes);
        if (tag) source.cursor = [bytes, tag];
      }
      source.bytes = bytes;
      source.digest = digest;
    }
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

const reply = r => r.type === 'assistant' && r.message && r.message.model && r.message.model !== '<synthetic>';
const tokenCount = u => (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_read_input_tokens || 0) + cacheWrites(u);
const hasTokenCount = u => [u?.input_tokens, u?.output_tokens, u?.cache_read_input_tokens, u?.cache_creation_input_tokens,
  u?.cache_creation?.ephemeral_5m_input_tokens, u?.cache_creation?.ephemeral_1h_input_tokens].some(Number.isFinite);

// Keep one token snapshot per reply. Billing details can appear in either copy independently.
function combineUsage(a, b) {
  // A tie on total tokens prefers the more advanced output counter, then the cache counters.
  const newer = tokenCount(b) - tokenCount(a) || (b.output_tokens || 0) - (a.output_tokens || 0)
    || cacheWrites(b) - cacheWrites(a) || (b.cache_read_input_tokens || 0) - (a.cache_read_input_tokens || 0)
    || Number(hasTokenCount(b)) - Number(hasTokenCount(a));
  const [best, other] = newer > 0 ? [b, a] : [a, b];
  const usage = { ...best };
  if (other.speed === 'fast') usage.speed = 'fast';
  if ((other.server_tool_use?.web_search_requests || 0) > (usage.server_tool_use?.web_search_requests || 0)) {
    usage.server_tool_use = other.server_tool_use;
  }
  if (a.cache_creation || b.cache_creation) {
    // A partial breakdown must not hide writes that are present in the aggregate.
    const writes = cacheWrites(best);
    const splits = [a.cache_creation, b.cache_creation].filter(cc => completeSplit(cc, writes));
    usage.cache_creation = splits.sort((x, y) => (y.ephemeral_1h_input_tokens || 0) - (x.ephemeral_1h_input_tokens || 0))[0];
  }
  return usage;
}

function mergeMessage(a, b, model = b.model) {
  if (!a) return b;
  return {
    model,
    usage: a.usage && b.usage ? combineUsage(a.usage, b.usage) : a.usage || b.usage,
    firstMs: Math.min(a.firstMs, b.firstMs),
    lastMs: Math.max(a.lastMs, b.lastMs),
  };
}

function collectUsage(messages, records) {
  for (const r of records) {
    if (!reply(r) || !r.message.id) continue;
    const { id, model, usage } = r.message;
    const t = ms(r);
    messages.set(id, mergeMessage(messages.get(id), { model, usage,
      firstMs: Number.isFinite(t) ? t : Infinity, lastMs: Number.isFinite(t) ? t : -Infinity }));
  }
}

function finalCostRecord(records, sessionId, dropped) {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type === 'assistant' && !(reply(r) && dropped?.has(r.message.id))) break;
    if (r.type === 'cost-state' && (!sessionId || r.sessionId === sessionId)) {
      return Number.isFinite(r.totalCostUSD) ? r : null;
    }
  }
  return null;
}

function* transcriptTurns(records, starts, prompt) {
  let work = [];
  for (const r of records) {
    if (starts(r)) {
      if (prompt && work.length) yield { prompt, work, next: r };
      prompt = r;
      work = [];
    } else if (prompt && (r.type === 'assistant' || (r.type === 'user' && toolResult(r)))) {
      work.push(r);
    }
  }
  if (prompt && work.length) yield { prompt, work };
}

// Each reply owns the preceding interval and any following tool results. A copied reply
// remains a time boundary. Long waits and timestamps that move backwards add no time.
function* workIntervals(prompt, work, identify) {
  let prev = ms(prompt);
  let owner;
  for (const r of work) {
    const t = ms(r);
    if (r.type === 'assistant' && (!Number.isFinite(t) || !Number.isFinite(prev) || t >= prev)) {
      owner = identify(r);
    }
    if (!Number.isFinite(t)) continue;
    if (Number.isFinite(prev) && t > prev) yield [owner, prev, t, r.type === 'user' ? r.agentId : undefined];
    prev = Math.max(Number.isFinite(prev) ? prev : t, t);
  }
}

function sessionInfo(records, accepts = promptRule(records), dropped) {
  const prompts = records.filter(accepts);
  if (prompts.length === 0) return null;
  const replies = {};
  let firstOwned = Infinity;
  let copiedMain = false;
  for (const r of records) {
    if (!reply(r)) continue;
    if (dropped?.has(r.message.id)) { copiedMain = true; continue; }
    replies[r.message.model] = (replies[r.message.model] || 0) + 1;
    const t = ms(r);
    if (t < firstOwned) firstOwned = t;
  }
  const models = Object.keys(replies);
  if (models.length === 0) return null;

  let turns = 0;
  let agentMs = 0;
  let firstOwnedPrompt;
  const agentWork = new Map(), agentTraces = new Set();
  for (const { prompt, work } of transcriptTurns(records, accepts === human || accepts === startsTurn ? startsTurn : legacyTurn)) {
    if (!work.some(r => r.type === 'assistant' && !dropped?.has(r.message?.id) && (!copiedMain || reply(r)))) continue;
    turns++;
    if (copiedMain && !firstOwnedPrompt && accepts(prompt)) {
      const text = promptText(prompt);
      if (readableTitle(text)) firstOwnedPrompt = text;
    }
    const clock = clockTurn(prompt, work, 'main', dropped);
    agentTraces.add(clock.trace);
    for (const id of clock.anchors.keys()) if (!dropped?.has(id) && !agentWork.has(id)) agentWork.set(id, []);
    for (const [id, start, end] of clock.intervals) {
      if (end - start > IDLE_MS) continue;
      appendRange(agentWork, id, start, end);
      agentMs += end - start;
    }
  }
  if (turns === 0) return null;

  const titled = records.filter(r => r.type === 'custom-title' && typeof r.customTitle === 'string' && r.customTitle.trim());
  const first = copiedMain ? firstOwnedPrompt || '' : prompts.map(promptText).find(readableTitle) || '';
  const started = copiedMain && Number.isFinite(firstOwned) ? firstOwned : records.map(ms).find(Number.isFinite);
  return {
    startedMs: started,
    name: (titled.length ? titled[titled.length - 1].customTitle.trim() : first.split('\n')[0]).slice(0, 60),
    model: models.sort((a, b) => replies[b] - replies[a])[0],
    turns,
    agentMs, agentWork, agentTraces,
  };
}

function withUsage(info, messages, own) {
  let tokens = 0;
  let output = 0;
  let estimate = 0;
  for (const { model, usage } of messages.values()) {
    if (!usage) continue;
    tokens += tokenCount(usage);
    output += usage.output_tokens || 0;
    const c = replyCost(model, usage);
    estimate = estimate === null || c === null ? null : estimate + c;
  }
  // Two sources, and each can only miss calls: Claude Code's own total covers just its last
  // process run (a reopened session can say $0), the estimate misses side calls the transcript
  // does not log (titles, compaction, internal Haiku). So the larger one wins.
  // shortcut: without an own total the estimate runs 0-15% low in real sessions; nothing better is logged.
  const known = [own, estimate].filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
  return { ...info, tokens, output, own, estimate, cost: known.length ? Math.max(...known) : null };
}

const eventId = r => r.uuid || (r.message?.id && r.message.id !== 'synthetic' && r.message.id !== '<synthetic>' ? r.message.id : '');
// A legacy main log can lose its prompt. Require the error's ID or a shared reply as well as the time.
function partialError(r, firstReply) {
  const scope = eventId(r) || firstReply;
  return scope && r.timestamp && JSON.stringify(['partial-error', scope, r.timestamp]);
}

// A sidechain's own prompts start its clock. A local error also ends work, even when
// Claude records no billable reply. Its event identity is used only for timing.
function clockTurn(prompt, work, source, dropped, main, agent, savedErrors) {
  const firstModel = work.find(r => reply(r) && r.message.id);
  const identify = r => {
    if (reply(r) && r.message.id) return r.message.id;
    if (savedErrors?.has(r)) return savedErrors.get(r);
    const partial = main && partialError(r, r.agentId || firstModel?.message.id);
    // A worker copy can lose its prompt without changing the error's ID and time.
    if (partial && (eventId(r) || r.agentId || main.has(partial))) return partial;
    const scope = eventId(r) || prompt.uuid || r.agentId || prompt.agentId || firstModel?.message.id || source;
    return JSON.stringify(['agent-event', scope, prompt.timestamp, r.timestamp]);
  };
  const anchors = new Map();
  let copied;
  for (const r of work) if (r.type === 'assistant') {
    const t = ms(r);
    const id = identify(r);
    if (agent && r.agentId && r.agentId !== agent) (copied ??= new Map()).set(id, r.agentId);
    anchors.set(id, Math.max(anchors.get(id) ?? -Infinity, Number.isFinite(t) ? t : -Infinity));
  }
  if (!anchors.size) return;
  const intervals = [], times = new Set();
  const first = anchors.keys().next().value;
  for (const [owner, start, end, toolAgent] of workIntervals(prompt, work, identify)) {
    const id = owner ?? first;
    if (!dropped?.has(id)) intervals.push([id, start, end, toolAgent]);
    times.add(start);
    times.add(end);
  }
  return { anchors, intervals, copied, trace: { anchors: [...anchors].filter(([, t]) => Number.isFinite(t)), times: [...times] } };
}

function collectAgentTurns(turns, records, source) {
  for (const { prompt, work } of transcriptTurns(records, startsTurn)) {
    const turn = clockTurn(prompt, work, source);
    if (turn) turns.push(turn);
  }
}

function appendRange(ranges, id, start, end) {
  if (!ranges.has(id)) ranges.set(id, []);
  const list = ranges.get(id);
  const last = list[list.length - 1];
  if (last && last[1] === start) last[1] = end;
  else list.push([start, end]);
}

// Another copy of a reply may omit the tool result immediately before it.
function collectToolWaits(waits, turn) {
  let previous;
  for (const [id, from] of turn.intervals) {
    if (previous && previous !== id && from > turn.anchors.get(previous)) {
      if (!waits.has(id)) waits.set(id, new Map());
      const prior = waits.get(id);
      prior.set(previous, Math.max(prior.get(previous) ?? -Infinity, from));
    }
    previous = id;
  }
}

// Every worker on the board passes the same growing list of saved traces. A trace never changes
// after it is built, so serialize each one once and index growing arrays incrementally.
const traceKeys = new WeakMap();
function traceKey(trace) {
  let key = traceKeys.get(trace);
  if (key === undefined) traceKeys.set(trace, key = JSON.stringify(trace));
  return key;
}

const traceIndices = new WeakMap();
function addTrace(trace, known, history) {
  if (!trace.anchors.length) return;
  const key = traceKey(trace);
  if (known.has(key)) return;
  known.add(key);
  for (const [id, end] of trace.anchors) {
    if (!history.has(id)) history.set(id, []);
    history.get(id).push({ trace, end });
  }
}

// Overlap counts for independent agents. Within copies of a turn, subtract the time
// already seen for its replies, even if a partial copy attributes a whole gap to one ID.
function unpaidAgentTime(turns, booked = new Map(), savedTraces = [], idleMs = IDLE_MS, sharedWaits) {
  const earned = new Map();
  if (!turns.length) return { earned, history: new Map() };
  const claimed = new Map();
  const claimedRanges = id => claimed.has(id) ? claimed.get(id) : booked.get(id) || undefined;
  // A shared reply identifies the common prefix even if each copy omitted different
  // earlier replies. Work after the shared reply may belong to independent agents.
  let base;
  if (Array.isArray(savedTraces)) {
    base = traceIndices.get(savedTraces);
    if (!base || savedTraces.length < base.len || (base.len > 0 && savedTraces[base.len - 1] !== base.last)) {
      base = { len: 0, last: undefined, known: new Set(), history: new Map() };
      traceIndices.set(savedTraces, base);
    }
    for (; base.len < savedTraces.length; base.len++) {
      base.last = savedTraces[base.len];
      addTrace(base.last, base.known, base.history);
    }
  }
  const known = new Set(), localHistory = new Map();
  function remember(trace) {
    if (!trace.anchors.length) return;
    const key = traceKey(trace);
    if (base?.known.has(key) || known.has(key)) return;
    known.add(key);
    for (const [id, end] of trace.anchors) {
      if (!localHistory.has(id)) localHistory.set(id, []);
      localHistory.get(id).push({ trace, end });
    }
  }
  if (!base) for (const trace of savedTraces) remember(trace);
  const updates = new Map(), undated = new Map(), waits = new Map();
  for (const turn of turns) {
    remember(turn.trace);
    if (turns.length > 1) collectToolWaits(waits, turn);
    if (turns.length > 1) for (const [id, from, to] of turn.intervals) {
      if (to <= turn.anchors.get(id)) appendRange(updates, id, from, to);
      // An undated reply still has tool checkpoints for the copy that saw its final update.
      else if (turn.anchors.get(id) === -Infinity) {
        if (!undated.has(id)) undated.set(id, new Set());
        undated.get(id).add(from).add(to);
      }
    }
  }
  for (const { anchors, intervals, checkpoints } of turns.sort((a, b) => b.anchors.size - a.anchors.size || b.intervals.length - a.intervals.length)) {
    const covered = [], prefixes = new Map();
    // Copies can retain different updates of a reply. Only the last update ends the shared work.
    let sharedEnd = -Infinity;
    for (const [id, end] of anchors) {
      // Reserve the rest of a streamed reply for the copy that saw it, even if it runs last.
      for (const [from, to] of updates.get(id) || []) {
        if (to > end) covered.push([Math.max(from, end), to]);
      }
      let latest = end;
      for (const list of [base?.history.get(id), localHistory.get(id)]) {
        if (!list) continue;
        for (const old of list) {
          latest = Math.max(latest, old.end);
          prefixes.set(old.trace, Math.max(prefixes.get(old.trace) ?? -Infinity, end, old.end));
        }
      }
      if (claimedRanges(id)) sharedEnd = Math.max(sharedEnd, latest);
    }
    // A copied reply can share tool work, but another agent's longer wait cannot cover our next reply.
    const through = new Map();
    for (const [id, , to] of intervals) through.set(id, Math.max(through.get(id) ?? sharedEnd, to));
    function cover(id, until) {
      for (const [from, to] of claimedRanges(id) || []) if (from < until) covered.push([from, Math.min(to, until)]);
    }
    for (const id of anchors.keys()) {
      cover(id, through.get(id) ?? sharedEnd);
      // On the board, only subtract a copied wait already charged to another worker.
      for (const [prior, until] of sharedWaits?.get(id) || []) if (anchors.has(prior)) cover(prior, until);
    }
    const boundaries = new Set(checkpoints);
    for (const [id, end] of anchors) for (const at of undated.get(id) || []) {
      if (at <= end) boundaries.add(at);
    }
    for (const [trace, until] of prefixes) {
      for (const t of trace.times) if (t <= until) boundaries.add(t);
      for (const [id] of trace.anchors) if (!anchors.has(id)) cover(id, until);
    }
    covered.sort((a, b) => a[0] - b[0]);
    const times = [...boundaries].sort((a, b) => a - b);
    let i = 0, j = 0;
    function book(id, start, end) {
      let at = start;
      const add = until => {
        if (until <= at) return;
        if (!claimed.has(id)) {
          const prior = booked.get(id);
          claimed.set(id, prior ? prior.map(r => [...r]) : []);
        }
        appendRange(claimed, id, at, until);
        if (booked.get(id) !== null) appendRange(earned, id, at, until);
      };
      while (i < covered.length && covered[i][0] < end) {
        const [from, to] = covered[i];
        add(from);
        at = Math.max(at, to);
        if (to > end) break;
        i++;
      }
      add(end);
    }
    for (const [id, start, end] of intervals) {
      // A gap looks idle in a partial transcript until another copy supplies a checkpoint.
      let prev = start;
      for (const [prior, until] of waits.get(id) || []) {
        if (anchors.get(prior) <= start && until <= end) prev = Math.max(prev, until);
      }
      if (end - prev > idleMs) {
        while (j < times.length && times[j] < end) {
          const t = times[j++];
          if (t <= prev) continue;
          if (t - prev <= idleMs) book(id, prev, t);
          prev = t;
        }
      }
      if (end - prev <= idleMs) book(id, prev, end);
    }
  }
  let mergedHistory;
  return {
    earned,
    get history() {
      if (mergedHistory) return mergedHistory;
      if (!base) return mergedHistory = localHistory;
      mergedHistory = new Map();
      for (const [id, list] of base.history) mergedHistory.set(id, list.slice());
      for (const [id, list] of localHistory) {
        mergedHistory.set(id, mergedHistory.has(id) ? mergedHistory.get(id).concat(list) : list.slice());
      }
      return mergedHistory;
    },
  };
}

const rangeMs = ranges => ranges.reduce((sum, [from, to]) => sum + to - from, 0);

function workerFiles(files) {
  const paths = [], copies = [];
  for (const file of files) {
    try { copies.push(readRecords(file)); paths.push(file); }
    catch { /* Another worktree can still contain a usable copy. */ }
  }
  return { paths, copies };
}

// Local errors have no model reply ID. Confirm both the event and its timestamp.
const workerEvent = r => reply(r) ? r.message.id : partialError(r, r.agentId);

function workerParents(agent, links) {
  const parents = new Set();
  for (let p = links?.get(agent); p && p !== agent && !parents.has(p); p = links.get(p)) parents.add(p);
  return parents;
}

// Only mixed logs and their recorded parents need to wait for the other files.
function workerLogs(logs, booked, parents) {
  const workers = [], mixed = new Map(), present = new Map();
  const linked = new Set(parents.values()), pending = new Map();
  function add(agent, readable, originals) {
    try {
      workers.push(workerLog(logs.get(agent), agent, booked, readable, originals, parents));
    } catch { if (booked) booked.unreadable = true; /* An unreadable worker cannot block the rest of the board. */ }
  }
  for (const [agent, files] of logs) {
    const readable = workerFiles(files);
    if (booked && readable.paths.length < files.length) booked.unreadable = true;
    if (!readable.copies.length) continue;
    const ids = new Map(), tools = new Set();
    for (const [index, copy] of readable.copies.entries()) {
      let last;
      for (const r of copy) {
        const foreign = r.agentId && r.agentId !== agent;
        if (foreign) mixed.set(agent, readable);
        if (startsTurn(r)) last = undefined;
        else if (r.type === 'assistant') {
          last = workerEvent(r);
          if (last && !foreign) ids.set(last, index);
        } else if (last && !foreign && toolResult(r)) {
          const at = ms(r);
          if (Number.isFinite(at)) tools.add(JSON.stringify([last, at]));
        }
      }
    }
    present.set(agent, { ids, tools });
    if (mixed.has(agent) || linked.has(agent)) pending.set(agent, readable);
    else add(agent, readable);
  }
  // A child can retain the rest of a parent's turn after the newest worktree disappears.
  for (const [agent, { copies }] of mixed) for (const parent of workerParents(agent, parents)) {
    const target = pending.get(parent);
    if (!target) continue;
    const known = present.get(parent).ids;
    for (const copy of copies) {
      const extra = new Map();
      for (const { work } of transcriptTurns(copy, startsTurn, {})) {
        const inherited = work.filter(r => r.agentId === parent);
        const ids = inherited.filter(r => r.type === 'assistant').map(workerEvent).filter(Boolean);
        const index = known.get(ids.find(id => known.has(id)));
        if (index === undefined || ids.every(id => known.has(id))) continue;
        if (!extra.has(index)) extra.set(index, []);
        for (const r of inherited) extra.get(index).push(r);
      }
      for (const [i, rows] of extra) target.copies[i] = mergeAgentCopies([target.copies[i], rows], true);
    }
  }
  for (const [agent, readable] of pending) add(agent, readable, mixed.has(agent) ? present : undefined);
  return workers;
}

// A worker's usage is a drill-down into its owner's counters. Its transcript has no separate bill.
function workerLog(files, agent, booked, { paths, copies } = workerFiles(files), present, links) {
  if (!copies.length) return;
  const source = path.basename(paths[0]), parents = workerParents(agent, links);
  if (!links) copies = copies.map(records => records.filter(r => !r.agentId || r.agentId === agent));
  const recorded = present && new Set(parents);
  if (present) copies = copies.map(records => {
    // A copied reply can keep its parent's ID. It still starts the child's next tool wait.
    const shared = new Set();
    let prompt, last;
    for (const r of records) {
      if (startsTurn(r)) { prompt = r; last = undefined; }
      if (r.type === 'assistant') {
        last = undefined;
        const id = workerEvent(r);
        if (!id) continue;
        if (!r.agentId || r.agentId === agent) { last = r; continue; }
        if (!present.get(r.agentId)?.ids.has(id) && !recorded.has(r.agentId)) continue;
        last = r;
        parents.add(r.agentId);
        if (prompt?.agentId === r.agentId) shared.add(prompt);
        shared.add(r);
      } else if (last && r.agentId && r.agentId !== agent && toolResult(r)) {
        if (last.agentId !== r.agentId && !recorded.has(r.agentId) &&
            !present.get(r.agentId)?.tools.has(JSON.stringify([workerEvent(last), ms(r)]))) continue;
        parents.add(r.agentId);
        shared.add(r);
      }
    }
    return records.filter(r => !r.agentId || r.agentId === agent || shared.has(r));
  });
  const saved = !Number.isFinite(booked.cutoffMs) ? copies : copies.map(copy => {
    let start;
    return copy.filter(r => {
      if (startsTurn(r)) start = ms(r);
      return (Number.isFinite(start) ? start : ms(r)) < booked.cutoffMs;
    });
  });
  const worker = workerRecords(saved, agent, booked, source);
  if (booked.local) {
    worker.local = new Set();
    for (const [i, copy] of copies.entries()) if (booked.local.has(path.dirname(paths[i]))) {
      for (const r of copy) if (reply(r) && r.message.id) worker.local.add(r.message.id);
    }
  }
  if (booked.timeline && saved.length > 1) {
    const versions = saved.map(copy => workerRecords([copy], agent, booked, source));
    if (versions.some(v => !isDeepStrictEqual(v, worker))) {
      worker.versions = versions.map((v, i) => ({ ...v, folder: path.dirname(paths[i]) }));
    }
  }
  // An update in one worktree can belong to a prompt that survives only in another.
  if (booked.timeline) {
    const longest = saved.reduce((a, b) => a.length >= b.length ? a : b);
    const complete = saved.every(copy => copy === longest || isDeepStrictEqual(copy, longest.slice(0, copy.length)));
    const history = complete ? longest : mergeAgentCopies(saved, true);
    const seen = new Map(), pending = [];
    let latest = -Infinity, tokens = 0, answered = false;
    for (const [i, r] of history.entries()) {
      const prompt = startsTurn(r);
      if (!prompt && r.type !== 'assistant' && !toolResult(r)) continue;
      const at = ms(r), until = latest;
      if (Number.isFinite(at)) {
        latest = Math.max(latest, at);
        // The next dated event proves when the preceding token counts were already present.
        while (pending.length) pending.pop().order = latest;
      }
      if (prompt) continue;
      const id = reply(r) && r.message.id;
      const order = Number.isFinite(at) ? latest : Infinity;
      // The next prompt may already be saved while its first reply is still pending.
      if (answered || (id && !Number.isFinite(at))) {
        // Keep file order even if the clock moves back. Only the search uses this time.
        const revision = { at: latest, order, until, tokens, read: main => workerRecords([history.slice(0, i)], agent, main, source) };
        if (!Number.isFinite(at)) pending.push(revision);
        (worker.revisions ??= []).push(revision);
      }
      if (r.type === 'assistant') answered = true;
      if (!id || booked.claimed?.has(id)) continue;
      const prior = seen.get(id) || 0, next = Math.max(prior, tokenCount(r.message.usage || {}));
      tokens += next - prior;
      const change = { id, at, order, tokens: next, total: tokens };
      if (!Number.isFinite(at)) pending.push(change);
      (worker.changes ??= []).push(change);
      seen.set(id, next);
    }
  }
  // Later updates to the same reply can replace the original zero in the merged log.
  if (booked.tokens) for (const copy of saved) for (const r of copy) {
    if (!reply(r) || booked.tokens.get(r.message.id) !== 0) continue;
    const { id, usage } = r.message;
    // A later update cannot establish the count at the time of the save.
    const ranges = booked.timed && booked.work.get(id), time = ms(r);
    const end = booked.lastReply.get(id);
    const later = end === undefined ? ranges?.length && ranges.every(([, to]) => time > to) : time > end;
    if (!later && hasTokenCount(usage)) {
      booked.counts.set(id, Math.max(booked.counts.get(id) ?? 0, tokenCount(usage)));
    }
  }
  if (saved.some((rows, i) => rows.length !== copies[i].length)) worker.whole = workerRecords(copies, agent, booked, source);
  worker.parents = parents;
  return worker;
}

function workerRecords(copies, agent, booked, source) {
  const messages = new Map();
  for (const copy of copies) collectUsage(messages, copy);
  const records = mergeAgentCopies(copies);
  const savedErrors = new Map();
  if (booked.timed) {
    let firstModel;
    for (const r of records) {
      if (startsTurn(r)) firstModel = undefined;
      else if (reply(r)) firstModel ??= r.message.id;
      else if (r.type === 'assistant') {
        const id = booked.savedError(r, firstModel, records, source);
        if (id) {
          savedErrors.set(r, id);
          messages.set(id, { lastMs: ms(r) });
        }
      }
    }
  }
  const turns = [], updates = [], missing = {};
  let leading;
  for (const { prompt, work } of transcriptTurns(records, startsTurn, missing)) {
    const turn = clockTurn(prompt, work, source, undefined, booked.claimed, agent, savedErrors);
    if (!turn) continue;
    // A copy can date the reply immediately before the first surviving timestamp.
    if (!Number.isFinite(ms(prompt))) {
      const first = work.findIndex(r => Number.isFinite(ms(r)));
      if (first > 0) {
        const id = work[first - 1].message?.id, to = ms(work[first]);
        if (turn.anchors.get(id) === -Infinity) {
          const tool = toolResult(work[first]);
          const range = tool && booked.work?.get(id)?.find(([a, b]) => a < to && b >= to);
          if (range) turn.intervals.unshift([id, range[0], to, work[first].agentId]);
          else if (tool || reply(work[first])) turn.wait = [id, to, tool ? id : work[first].message.id];
        }
      }
    }
    let prior;
    for (const r of work) {
      if (r.type === 'assistant') prior = reply(r) && r.message.id;
      else if (!booked.timed && turn.anchors.get(prior) === -Infinity && Number.isFinite(ms(r))) updates.push([prior, ms(r), true]);
    }
    for (const [id, from, to, toolAgent] of turn.intervals) {
      if (!booked.timed && (!toolAgent || toolAgent === agent)) continue;
      if (to <= turn.anchors.get(id)) continue;
      const start = Math.max(from, booked.lastReply?.get(id) ?? from);
      if (to > start && to - start <= IDLE_MS) (turn.tools ??= []).push([id, start, to, toolAgent]);
    }
    // The first surviving replies can prove time without proving a prompt.
    if (prompt === missing) { leading = turn; continue; }
    // A streamed reply can gain time and tokens without adding another reply ID.
    let end = -Infinity, tokens = 0;
    for (const [id, at] of turn.anchors) {
      end = Math.max(end, at);
      tokens += tokenCount(messages.get(id)?.usage || {});
    }
    turns.push({ ...turn, start: ms(prompt), end, tokens });
  }
  // Only tool results before a shared reply prove activity in its copied prefix.
  let nextReply;
  if (!booked.timed) for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (startsTurn(r)) nextReply = undefined;
    else if (reply(r)) nextReply = r.message.id;
    else if (!toolResult(r)) continue;
    const time = ms(r);
    if (nextReply && Number.isFinite(time)) updates.push([nextReply, time]);
  }
  return { agent, turns, messages, updates, leading };
}

// A receipt groups work by reply. Give each paid interval to one worker, leaving gaps and copies with the owner.
function savedToolTime(owner, ranges) {
  const parent = owner.log.agent, events = [], active = new Map(), assigned = new Map();
  function interval(from, to, agent) {
    events.push([from, agent, 1], [to, agent, -1]);
  }
  for (const [from, to] of ranges) interval(from, to);
  for (const span of owner.tools) interval(...span);
  let paid = 0, prev;
  // Consecutive waits keep their place ahead of a descendant's copy.
  for (const [at, agent, change] of events.sort((a, b) => a[0] - b[0] || b[2] - a[2])) {
    if (paid && at > prev) {
      const worker = !active.size || active.has(parent) ? parent : active.keys().next().value;
      appendRange(assigned, worker, prev, at);
    }
    if (agent === undefined) paid += change;
    else {
      const count = (active.get(agent) || 0) + change;
      if (count) active.set(agent, count);
      else active.delete(agent);
    }
    prev = at;
  }
  return assigned;
}

function workerStats(worker, booked, includeLogs = false) {
  const { agent, turns, messages } = worker;
  const eligible = id => !booked.tokens || booked.tokens.has(id) ||
    (includeLogs && !booked.copied.has(id) && !booked.work.has(id));
  // A selected child copy can supply the saved count and time while the parent keeps the turn.
  const usage = id => booked.original ? booked.sample?.get(id) || messages.get(id) : (booked.best || messages).get(id);
  // A copied prompt can prove timing for the parent without creating a turn in its log.
  const borrowed = new Set();
  if (worker.leading) for (const id of worker.leading.anchors.keys()) {
    const owner = booked.owners.get(id);
    if (owner?.borrowed && owner.log === worker) borrowed.add(owner.turn);
  }
  // The prompt and replies stay together. A copy can still own tool work after a shared reply.
  const sources = [...turns, ...borrowed];
  if (worker.leading) sources.push(worker.leading);
  const timing = sources.map(turn => {
    const intervals = [];
    if (booked.timed) {
      for (const id of turn.anchors.keys()) {
        const owner = booked.owners.get(id), ranges = booked.work.get(id);
        if (!ranges?.length || (borrowed.has(turn) && owner?.log !== worker)) continue;
        if (turn === worker.leading && owner?.log === worker && owner.turn !== turn) continue;
        const saved = owner?.tools ? (owner.assigned ??= savedToolTime(owner, ranges)).get(agent)
          : (!owner || owner.log === worker) && ranges;
        for (const [from, to] of saved || []) intervals.push([id, from, to]);
      }
      return { ...turn, intervals };
    }
    const checkpoints = [];
    let through = -Infinity;
    function extend(id, from) {
      const last = usage(id)?.lastMs;
      if (last > from) {
        intervals.push([id, from, last]);
        through = last;
        booked.traces.push({ anchors: [[id, last]], times: [last] });
      }
    }
    let spans = turn.intervals;
    if (turn.wait) {
      const [prior, to, id] = turn.wait;
      const last = booked.best?.get(prior)?.lastMs;
      const from = Number.isFinite(last) ? last : booked.owners.get(prior)?.start;
      if (id && from < to) spans = [[id, from, to], ...spans];
    }
    for (let [id, from, to, toolAgent] of spans) {
      if (messages.has(id) && !eligible(id)) continue;
      if (toolAgent && toolAgent !== agent && !borrowed.has(turn)) continue;
      const owner = booked.owners.get(id);
      if (to < through) checkpoints.push(to);
      from = Math.max(from, through);
      if (owner?.start > from) from = owner.start;
      if (borrowed.has(turn) && owner?.log !== worker) continue;
      if (borrowed.has(turn)) {
        if (toolAgent !== agent) to = Math.min(to, usage(id)?.lastMs ?? turn.anchors.get(id));
      } else if (owner && owner.log !== worker) {
        const last = booked.best?.get(id)?.lastMs ?? owner.turn.anchors.get(id);
        from = Math.max(from, last);
      } else if (booked.sample) {
        const last = booked.sample.get(id)?.lastMs;
        if (Number.isFinite(last) && last < turn.anchors.get(id)) to = Math.min(to, last);
      }
      if (from < to) intervals.push([id, from, to]);
      // Another copy can extend this reply into the next interval in our own log.
      if (booked.best && owner?.log === worker && owner.turn === turn && !owner.reserved && to === turn.anchors.get(id)) {
        extend(id, Math.max(from, to));
      }
    }
    // A copy can contain the final update without the prompt that started its clock.
    const until = borrowed.has(turn)
      ? intervals.at(-1)?.[2] ?? turn.start
      : turn.intervals.at(-1)?.[2] ?? Math.max(turn.end, turn.start);
    if (booked.best) for (const id of turn.anchors.keys()) {
      const owner = booked.owners.get(id);
      if (owner?.turn !== turn || owner.log !== worker || owner.reserved) continue;
      for (const at of owner.checkpoints || []) checkpoints.push(at);
      const from = turn === worker.leading && !turn.intervals.length ? usage(id)?.firstMs : until;
      if (Number.isFinite(from)) extend(id, Math.max(through, from));
    }
    return { ...turn, intervals, checkpoints };
  });
  if (!booked.timed) for (const id of messages.keys()) {
    const owner = booked.owners.get(id);
    const intervals = owner?.copiedTools?.get(agent);
    if (intervals) timing.push({ ...owner.turn, intervals });
  }
  // A saved error can lose its original prompt and still have a receipt under its event ID.
  if (booked.timed) for (const [id, message] of messages) {
    const ranges = booked.work.get(id);
    if (booked.owners.has(id) || worker.leading?.anchors.has(id) || !ranges?.length) continue;
    timing.push({ anchors: new Map([[id, message.lastMs]]), intervals: ranges.map(([from, to]) => [id, from, to]),
      trace: { anchors: [], times: [] } });
  }
  // Receipt ranges already passed the idle check, sometimes with checkpoints from other copies.
  const { earned } = unpaidAgentTime(timing, booked.claimed, booked.traces, booked.timed ? Infinity : IDLE_MS,
    booked.timed ? undefined : booked.waits);
  const billable = new Map();
  for (const id of messages.keys()) {
    const owner = booked.owners.get(id);
    const own = owner ? owner.log === worker && !owner.reserved : !booked.claimed.has(id);
    if (own && eligible(id)) billable.set(id, usage(id));
  }
  const owned = new Set([...earned.keys(), ...billable.keys()]);
  const active = turns.filter(turn => [...turn.anchors.keys()].some(id => owned.has(id)));
  // A legacy save can end between two turns of the same worker. Keep each complete prefix.
  const leading = new Set(owned), pending = new Set(owned);
  for (const turn of active) for (const id of turn.anchors.keys()) leading.delete(id);
  let tokens = 0, agentMs = 0, model, start = Infinity, end = -Infinity, count = 0;
  const snapshot = () => ({ started: stamp(start), end, agentMinutes: agentMs / 60000, turns: count, tokens, model });
  function add(ids, trace) {
    const claims = booked.timeline ? [] : undefined;
    for (const id of ids) {
      if (!pending.delete(id)) continue;
      const owner = booked.owners.get(id);
      if (owner?.log === worker && Number.isFinite(owner.start)) {
        start = Math.min(start, owner.start);
        // An undated reply cannot finish before its own prompt.
        end = Math.max(end, owner.start);
      }
      const message = billable.get(id), ranges = earned.get(id) || [];
      claims?.push([id, ranges, message]);
      for (const [from, to] of ranges) {
        agentMs += to - from;
        start = Math.min(start, from);
        end = Math.max(end, to);
      }
      if (!message) continue;
      const u = message.usage;
      if (booked.tokens?.has(id)) {
        if (tokens !== null) tokens += booked.tokens.get(id);
      } else if (!hasTokenCount(u)) tokens = null;
      else if (tokens !== null) tokens += tokenCount(u);
      start = Math.min(start, message.firstMs);
      end = Math.max(end, message.lastMs);
      model ??= message.model;
    }
    if (tokens !== null && Number.isFinite(start) && (tokens || agentMs)) booked.timeline?.push({ agent, stats: snapshot(), claims, trace });
  }
  if (leading.size) add(leading);
  for (const turn of active) {
    count++;
    add(turn.anchors.keys(), turn.trace);
  }
  // Import receipts also store zero for a reply with no token fields.
  if (booked.tokens && (booked.logOnly || !tokens) &&
      [...billable.keys()].some(id => booked.tokens.get(id) === 0 && !booked.measuredZero(id))) tokens = null;
  if (!Number.isFinite(start) || (tokens === null && !agentMs && !count)) return;
  for (const id of owned) booked.claimed.set(id, (booked.claimed.get(id) || []).concat(earned.get(id) || []));
  for (const turn of active) booked.traces.push(turn.trace);
  return snapshot();
}

// A fork can restore the missing prompt for a reply already paid for in another chat.
function paidReplies(dir, rows) {
  const paid = new Map(), seen = new Set();
  for (const { raw } of rows) {
    const ref = importUsageRef(raw);
    if (!ref || seen.has(ref)) continue;
    let receipt;
    try { receipt = readReceipt(raw, dir, undefined, seen); } catch { continue; }
    if (!receipt) continue;
    for (const item of receipt.items) {
      if (Array.isArray(item) && item[1]) paid.set(item[0], (paid.get(item[0]) || 0) + item[1]);
    }
  }
  return paid;
}

// The receipt covers the whole session. Reserve the main chat's work before attributing worker time.
function workerReceipt({ raw: row, turns, level }, dir, sources, session, liveSave, paidTokens) {
  let saved;
  try { saved = readReceipt(row, dir); } catch { /* No verifiable breakdown. */ }
  // An earlier receipt can still verify its own intervals after a live save. Tokens alone cannot.
  const timed = saved?.timeMatches || (liveSave && saved?.agentWork.size > 0);
  const logOnly = saved ? !timed : liveSave || level === 'import' || !!importUsageRef(row);
  const tokens = saved ? new Map() : undefined, main = new Map(), traces = [];
  const legacyCopies = [];
  const copied = new Set(), folders = new Set();
  for (const item of saved?.items || []) {
    if (Array.isArray(item)) tokens.set(item[0], item[1]);
    else copied.add(item);
  }
  // The final reply can come after the last active interval when an idle gap was excluded.
  const lastReply = new Map(), counts = new Map();
  function measuredZero(id) {
    const count = counts.get(id);
    return count === 0 || (timed && saved.agentWork.get(id)?.length && paidTokens(id) >= (count ?? 1));
  }
  if (timed) for (const { anchors } of saved.agentTraces) {
    for (const [id, at] of anchors) lastReply.set(id, Math.max(at, lastReply.get(id) ?? -Infinity));
  }
  // Match a local error only when its scope and timestamp identify one saved event.
  const events = new Map();
  function remember(scope, time, id) {
    const key = JSON.stringify([scope, time]);
    if (events.get(key) !== id) events.set(key, events.has(key) ? null : id);
  }
  if (timed) for (const id of saved.agentWork.keys()) {
    if (!id.startsWith('["agent-event",')) continue;
    try {
      const [, scope, , time] = JSON.parse(id);
      remember(scope, Date.parse(time), id);
    } catch { /* An opaque reply ID can share this prefix. */ }
  }
  function savedError(r, firstModel, records, source) {
    if (!r.timestamp || !events.size) return;
    const own = eventId(r), time = ms(r);
    const key = JSON.stringify([own || r.agentId || firstModel || source, time]);
    if (own || events.has(key)) return events.get(key);
    // A missing prompt may have supplied the error's scope. Its saved turn still links the replies.
    const replies = new Set(records.filter(reply).map(r => r.message.id));
    let match;
    for (const { anchors } of saved.agentTraces) {
      if (!anchors.some(([id]) => replies.has(id))) continue;
      for (const [id, at] of anchors) {
        if (time !== at || !id.startsWith('["agent-event",') || !saved.agentWork.has(id)) continue;
        if (match && match !== id) return;
        match = id;
      }
    }
    return match;
  }
  let readable = false, unreadable = false;
  const ref = importUsageRef(row);
  if (!saved && ref?.startsWith('v2.') && fs.lstatSync(path.join(dir, 'import-usage', ref.slice(3) + '.json'), { throwIfNoEntry: false })?.isFile()) {
    unreadable = true;
  }
  for (const folder of sources) {
    const file = path.join(folder, session + '.jsonl');
    let records;
    try {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      records = readRecords(file);
    } catch { unreadable = true; continue; }
    readable = true;
    folders.add(path.join(folder, session, 'subagents'));
    if (!saved && !logOnly) legacyCopies.push(records);
    // A recorded automated run owns its main intervals just like an interactive chat.
    const info = sessionInfo(records, startsTurn);
    // A partial main log still owns verified work through its last surviving reply or tool result.
    let partial, firstModel, hasPrompt = false;
    for (const r of records) {
      if (r.type === 'assistant') {
        let id;
        if (reply(r)) {
          id = r.message.id;
          firstModel ??= id;
        } else if (!timed) {
          id = partialError(r, hasPrompt ? undefined : firstModel);
        } else id = savedError(r, firstModel, records, 'main');
        partial = undefined;
        if (!id) continue;
        if (!main.has(id)) main.set(id, []);
        // A lost prompt can leave only an idle gap before this reply and tool work after it.
        partial = info?.agentWork.get(id)?.some(([from]) => from < ms(r)) ? undefined : id;
      } else if (startsTurn(r)) {
        hasPrompt = true;
        partial = firstModel = undefined;
      } else if (r.type !== 'user' || !toolResult(r)) continue;
      if (!partial) continue;
      const end = ms(r);
      if (!Number.isFinite(end)) continue;
      if (!timed) {
        // Without a receipt the reply still bounds its copied prefix. Later tool work can be new.
        appendRange(main, partial, -Infinity, end);
        continue;
      }
      for (const [from, to] of saved.agentWork.get(partial) || []) {
        if (from < end) appendRange(main, partial, from, Math.min(end, to));
      }
    }
    if (!info) continue;
    for (const [id, ranges] of info.agentWork) main.set(id, (main.get(id) || []).concat(ranges));
    for (const trace of info.agentTraces) traces.push(trace);
  }
  if (!readable) return;
  let mainTokens = 0, mainMs = 0, cutoffMs;
  if (legacyCopies.length && turns) {
    // The saved turn count applies once to the whole session, even across worktrees.
    const history = mergeAgentCopies(legacyCopies);
    // If the opening prompt is lost, only the time from the first surviving event is known.
    let answered = 0;
    const ids = new Set();
    for (const { prompt, work, next } of transcriptTurns(history, startsTurn, history[0])) {
      const turn = clockTurn(prompt, work, 'main');
      if (!turn) continue;
      for (const id of turn.anchors.keys()) ids.add(id);
      for (const [, from, to] of turn.intervals) if (to - from <= IDLE_MS) mainMs += to - from;
      if (++answered === turns) {
        if (next) cutoffMs = ms(next);
        break;
      }
    }
    const usage = new Map();
    for (const copy of legacyCopies) collectUsage(usage, copy);
    for (const id of ids) {
      const message = usage.get(id);
      if (message?.usage) mainTokens += tokenCount(message.usage);
    }
  }
  const local = (saved || level === 'import') && folders.size < sources.size ? folders : undefined;
  return { tokens, copied, local, mainTokens, mainMs, cutoffMs, logOnly, timeline: saved || logOnly ? undefined : [],
    savedError, claimed: main, traces, work: saved?.agentWork, timed, lastReply, counts, measuredZero, unreadable, receipts: saved?.receipts };
}

function sessionStats(records, subagentRecords = [], sessionId = '') {
  const info = sessionInfo(records);
  if (!info) return null;
  const messages = new Map();
  collectUsage(messages, records);
  const { agentWork, agentTraces, ...stats } = info;
  const turns = [];
  // Older callers pass a single flat transcript.
  const transcripts = Array.isArray(subagentRecords[0]) ? subagentRecords : [subagentRecords];
  for (const [index, agent] of transcripts.entries()) {
    collectAgentTurns(turns, agent, index);
    collectUsage(messages, agent);
  }
  for (const ranges of unpaidAgentTime(turns, agentWork, agentTraces).earned.values()) stats.agentMs += rangeMs(ranges);
  return withUsage(stats, messages, finalCostRecord(records, sessionId)?.totalCostUSD ?? null);
}

// Same stamp and quoting as the band (hooks/band/metrics.ts), so the board reads both alike.
const two = n => String(n).padStart(2, '0');
const stamp = t => { const d = new Date(t); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };

function csvRow(sessionId, project, s) {
  return [`${sessionId}-${s.startedMs}`, stamp(s.startedMs), project, s.name, s.cost === null ? '' : s.cost.toFixed(2), s.turns,
    (s.agentMs / 60000).toFixed(1), s.tokens, s.output, '', '', '', '', '', 'import', s.model].map(csvField).join(',');
}

// Deduplicate sessions across timestamps and projects. Old ledgers only know the first eight characters.
function sessionOf(row) {
  const key = rowKey(row);
  return key.slice(0, key.lastIndexOf('-'));
}

const alreadyRecorded = (have, id) => have.has(id) || have.has(id.slice(0, 8));

function mergeRows(existing, rows, have = new Set()) {
  const kept = ledgerRows(existing);
  const recorded = new Set(have);
  for (const row of kept) recorded.add(sessionOf(row));
  const added = rows.filter(row => {
    const id = sessionOf(row);
    if (alreadyRecorded(recorded, id)) return false;
    recorded.add(id);
    return true;
  });
  return { text: [CSV_HEADER, ...kept, ...added].join('\n') + '\n', added: added.length };
}

const TEMP = [os.tmpdir(), '/tmp/', '/private/tmp/', '/var/folders/', '/private/var/folders/'];
const temporary = cwd => typeof cwd === 'string' && (TEMP.some(t => cwd.startsWith(t)) || cwd === '/tmp');
// A worktree counts for its main repo: the desktop app's <repo>/.claude/worktrees/<name> even
// after it is gone, and any git worktree through its common .git dir.
function projectOf(cwd, cache) {
  if (!cache.has(cwd)) {
    let root = cwd.split(/[\\/]\.claude[\\/]worktrees[\\/]/)[0];
    if (fs.existsSync(root)) {
      const git = spawnSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
      if (git.status === 0 && /[\\/]\.git$/.test(git.stdout.trim())) root = path.dirname(git.stdout.trim());
    }
    cache.set(cwd, path.basename(root.replace(/[\\/]+$/, '')) || root);
  }
  return cache.get(cwd);
}

function ledgerDir() {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'ponytail', 'band');
}

function readSession(id, copies) {
  let accepts = legacyPrompt;
  const best = new Map();
  let own = null;
  let start = Infinity;
  const messages = new Map();
  const agentFiles = new Map();
  for (const copy of copies) {
    let records;
    try { records = readRecords(copy.p, copy); } catch (e) { records = []; }
    if (temporary(copy.cwd)) continue;
    for (const r of records) {
      const t = ms(r);
      if (t < start) start = t;
    }
    accepts = promptRule(records, accepts);
    // A later copy can supply SDK evidence. Keep the longest explicitly interactive candidate too.
    const rules = copies.length > 1 && accepts === legacyPrompt ? [legacyPrompt, interactivePrompt] : [accepts];
    for (const rule of rules) {
      if (!copy.cwd || records.length <= (best.get(rule)?.length || 0)) continue;
      const info = sessionInfo(records, rule);
      if (info && Number.isFinite(info.startedMs)) best.set(rule, { info, cwd: copy.cwd, length: records.length });
    }
    if (copies.length === 1 && !best.size) continue;
    const cost = finalCostRecord(records, id)?.totalCostUSD ?? null;
    if (cost !== null && (own === null || cost > own)) own = cost;
    collectUsage(messages, records);
    let files;
    try { files = fs.readdirSync(copy.sub); } catch (e) { continue; }
    for (const file of files.filter(f => /^agent-.*\.jsonl$/.test(f))) {
      if (!agentFiles.has(file)) agentFiles.set(file, []);
      agentFiles.get(file).push(path.join(copy.sub, file));
    }
  }
  const selected = best.get(accepts);
  if (!selected) return;

  const agentTurns = [];
  for (const [name, files] of agentFiles) {
    // Worktrees may have overlapping or partial copies of the same agent's timeline.
    const copies = [];
    for (const file of files) {
      let records;
      try { records = readRecords(file); } catch (e) { continue; }
      collectUsage(messages, records);
      copies.push(records);
    }
    collectAgentTurns(agentTurns, copies.length > 1 ? mergeAgentCopies(copies) : copies[0] || [], name);
  }
  return { id, copies, accepts, ...selected, start, own, messages, agentTurns };
}

// Shared events anchor partial copies. Between anchors take the earlier head of the two
// remaining streams. Sorting a single stream would turn out-of-order replies into active time.
function mergeAgentCopies(copies, keepUpdates = false) {
  const updates = keepUpdates && new Map();
  let merged = new Map();
  for (const records of copies) {
    const incoming = new Map();
    for (const r of records) {
      const kind = startsTurn(r) ? 'prompt' : r.type === 'assistant' ? 'reply' : toolResult(r) ? 'tool' : '';
      if (!kind) continue;
      const key = JSON.stringify([r.timestamp, kind, r.message?.id]);
      incoming.set(key, r);
      // Copies of a streamed reply can carry different counts at the same timestamp.
      if (updates && reply(r) && r.message.id) {
        if (!updates.has(key)) updates.set(key, new Map());
        const { usage } = r.message;
        updates.get(key).set(hasTokenCount(usage) ? tokenCount(usage) : -1, r);
      }
    }
    const next = new Map();
    const left = merged.entries(), right = incoming.entries();
    let a = left.next().value, b = right.next().value;
    while (a || b) {
      if (!a || (b && !merged.has(b[0]) && (incoming.has(a[0]) || ms(b[1]) < ms(a[1])))) {
        next.set(b[0], b[1]);
        incoming.delete(b[0]);
        b = right.next().value;
      } else {
        next.set(a[0], a[1]);
        merged.delete(a[0]);
        if (b && a[0] === b[0]) {
          incoming.delete(b[0]);
          b = right.next().value;
        }
        a = left.next().value;
      }
    }
    merged = next;
  }
  if (!updates) return [...merged.values()];
  return [...merged].flatMap(([key, r]) => {
    const versions = updates.get(key);
    return versions ? [...versions].sort(([a], [b]) => a - b).map(([, event]) => event) : r;
  });
}

// Only reply IDs and usage survive the scan. Reread main transcripts for timing only when a fork lost replies.
function forkInfo(session, dropped, lastWorkMs, onlyCharge) {
  let own = null;
  let costTime = NaN;
  let longest = 0;
  let info;
  for (const copy of session.copies) {
    if (!copy.digest || temporary(copy.cwd)) continue;
    const records = readRecords(copy.p, copy);
    const cost = finalCostRecord(records, session.id, dropped);
    if (cost) {
      // Subagent work can appear only in a separate file. Its timestamp relates it to the main cost.
      const costMs = ms(cost);
      const coversWork = Number.isFinite(costMs) && Number.isFinite(lastWorkMs)
        ? costMs >= lastWorkMs : records.some(r => reply(r) && !dropped.has(r.message.id));
      if ((onlyCharge || coversWork) && (own === null || cost.totalCostUSD > own)) {
        own = cost.totalCostUSD;
        costTime = costMs;
      }
    }
    if (!copy.cwd || records.length <= longest) continue;
    const candidate = sessionInfo(records, session.accepts, dropped);
    if (candidate && Number.isFinite(candidate.startedMs)) {
      longest = records.length;
      info = candidate;
    }
  }
  return { info, own, costTime };
}

function combinedMessages(sessions) {
  const best = new Map();
  for (const session of sessions) {
    for (const [id, message] of session.messages) {
      const prior = best.get(id);
      best.set(id, mergeMessage(prior, message, prior?.usage ? prior.model : message.model));
    }
  }
  return best;
}

function prepareSession(session, dropped) {
  if (!dropped.size) return { info: session.info, own: session.own };
  const models = new Map();
  let firstWorkMs = Infinity, lastWorkMs = -Infinity;
  for (const [id, message] of session.messages) {
    if (dropped.has(id)) continue;
    firstWorkMs = Math.min(firstWorkMs, message.firstMs);
    lastWorkMs = Math.max(lastWorkMs, message.lastMs);
    models.set(message.model, (models.get(message.model) || 0) + 1);
  }
  return { ...forkInfo(session, dropped, lastWorkMs, !models.size), models, firstWorkMs };
}

function retainedInfo(session, { info, own, costTime, models, firstWorkMs }, extra) {
  if (info) return { ...info, own };
  if (!models.size && !(own > 0) && !extra) return null;
  // All main replies were copied. Subagent usage and updated counters do not start a turn.
  const model = [...models.keys()].sort((a, b) => models.get(b) - models.get(a))[0] || extra?.model || '';
  const startedMs = [firstWorkMs, extra?.lastMs, costTime, session.info.startedMs].find(Number.isFinite);
  return { ...session.info, model, startedMs, turns: 0, agentMs: 0, own };
}

// Match shared estimates to reported charges. Reverse edges let a bill move from one reply
// to another when a second bill covers only the first (a capacitated bipartite matching).
function coverSharedPrices(pricing) {
  const participants = new Map();
  for (const [id, row] of pricing.entries()) {
    for (const item of row.items) {
      const key = typeof item === 'string' ? item : item[0];
      if (!participants.has(key)) participants.set(key, []);
      participants.get(key).push(id);
    }
  }
  const source = [], sink = [];
  function connect(from, to, capacity) {
    const back = { to: from, capacity: 0 };
    const edge = { to, capacity, back };
    back.back = edge;
    from.push(edge);
    to.push(back);
    return edge;
  }
  const bills = new Map();
  for (const [sessionId, row] of pricing.entries()) {
    if (row.stats.estimate === null) continue;
    let privateCost = row.stats.estimate;
    for (const item of row.items) {
      if (typeof item === 'string') continue;
      const [id, , , price] = item;
      if (!(price > 0) || participants.get(id).length < 2) continue;
      row.prices.set(id, price);
      row.sharedPrice += price;
      privateCost -= price;
    }
    const own = Math.min(row.stats.own || 0, row.saved === undefined ? Infinity : row.saved || 0);
    row.base = Math.max(own, privateCost, 0);
    const available = own - Math.max(0, privateCost);
    if (available > 0) {
      const bill = [];
      bills.set(sessionId, bill);
      connect(source, bill, available);
    }
  }
  if (!bills.size) return;
  const groups = [];
  const pendingOwners = [];
  for (const row of pricing.values()) {
    if (!row.prices.size) continue;
    const owner = [];
    const byBills = new Map();
    for (const [id, price] of row.prices) {
      const eligible = participants.get(id).filter(s => bills.has(s));
      if (!eligible.length) continue;
      // Replies seen by exactly the same processes share one edge, even for long copied histories.
      const key = eligible.join('\0');
      let group = byBills.get(key);
      if (!group) {
        const node = [];
        for (const bill of eligible) connect(bills.get(bill), node, Infinity);
        group = { row, edge: connect(node, owner, 0) };
        byBills.set(key, group);
        groups.push(group);
      }
      group.edge.capacity += price;
    }
    if (!byBills.size) continue;
    if (row.saved === undefined) pendingOwners.push(owner);
    else if (row.saved !== null) {
      // Only a discount visible in the immutable row can have consumed a shared charge.
      const gross = row.base + row.sharedPrice;
      const used = gross.toFixed(2) === row.saved.toFixed(2) ? 0 : Math.max(0, gross - row.saved);
      if (used > 0) connect(owner, sink, used);
    }
  }
  for (;;) {
    const via = new Map([[source, null]]);
    const queue = [source];
    for (let i = 0; i < queue.length && !via.has(sink); i++) {
      for (const edge of queue[i]) {
        if (edge.capacity <= 0 || via.has(edge.to)) continue;
        via.set(edge.to, edge);
        queue.push(edge.to);
      }
    }
    if (!via.has(sink)) {
      if (!pendingOwners.length) break;
      // Preserve discounts already written before matching available charges to new rows.
      for (const owner of pendingOwners) connect(owner, sink, Infinity);
      pendingOwners.length = 0;
      continue;
    }
    const path = [];
    let amount = Infinity;
    for (let at = sink; at !== source;) {
      const edge = via.get(at);
      path.push(edge);
      amount = Math.min(amount, edge.capacity);
      at = edge.back.to;
    }
    for (const edge of path) {
      edge.capacity -= amount;
      edge.back.capacity += amount;
    }
  }
  for (const { row, edge } of groups) row.covered += edge.back.capacity;
}

// Old rows contain only totals. Accept a prefix only if it reproduces the stored row, including its turns.
function savedPrefix(session, row) {
  if (!row || session.copies.length !== 1) return;
  const tokens = Number(/^(?:(?:"(?:[^"]|"")*"|[^",]*),){7}(\d+),/.exec(row)?.[1]);
  if (!Number.isSafeInteger(tokens)) return;
  const copy = session.copies[0];
  const records = readRecords(copy.p, copy);
  const seen = new Map();
  let total = 0, start = -1, end = records.length;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (!reply(r) || !r.message.id) continue;
    const before = seen.get(r.message.id)?.usage;
    collectUsage(seen, [r]);
    const after = seen.get(r.message.id).usage;
    total += (after ? tokenCount(after) : 0) - (before ? tokenCount(before) : 0);
    if (total === tokens && start < 0) start = i + 1;
    if (total > tokens && end === records.length) end = i;
  }
  if (start < 0 || seen.size !== session.messages.size) return;
  for (const [id, message] of seen) {
    const combined = session.messages.get(id);
    if (!combined || tokenCount(message.usage || {}) !== tokenCount(combined.usage || {})) return;
  }
  // A rename, tool result or cost record can change the CSV while its token count stays the same.
  for (let cut = start; cut <= end; cut++) {
    const prefix = records.slice(0, cut);
    const stats = sessionStats(prefix, [], session.id);
    if (!stats || csvRow(session.id, session.project, stats) !== row) continue;
    const messages = new Map();
    collectUsage(messages, prefix);
    return { own: stats.own, items: [...messages].map(([id, message]) => usageItem(id, message)) };
  }
}

function usageItem(id, { model, usage }) {
  return usage ? [id, tokenCount(usage), usage.output_tokens || 0, replyCost(model, usage)] : [id, 0, 0, 0];
}

// A string is a copied reply. A tuple records only the tokens, output and price booked in this row.
// Publish the immutable receipt first. The CSV's hash commits to exactly those counters.
function saveReceipt(dir, stats, previous, cursors) {
  const chunk = previous ? [stats.own, stats.items, previous, cursors] : [stats.own, stats.items];
  if (stats.agentWork?.size) chunk[4] = [...stats.agentWork];
  if (stats.agentTraces?.size) chunk[5] = [...stats.agentTraces];
  if (stats.agentMs !== undefined) chunk[6] = Number((stats.agentMs / 60000).toFixed(1));
  const data = JSON.stringify(chunk);
  const hash = createHash('sha256').update(data).digest('hex');
  const folder = path.join(dir, 'import-usage');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  atomicWrite(path.join(folder, hash + '.json'), data);
  return 'v2.' + hash;
}

function rowUsage(raw) {
  const fields = /^(?:(?:"(?:[^"]|"")*"|[^",]*),){5}(\d+),(\d+(?:\.\d+)?),(\d+),(\d+),/.exec(raw);
  return fields && { turns: Number(fields[1]), minutes: Number(fields[2]), tokens: Number(fields[3]), output: Number(fields[4]) };
}

function readReceipt(raw, dir, session, counted) {
  let ref = importUsageRef(raw);
  if (!ref) return;
  const merged = new Map(), visited = new Set(), agentWork = new Map(), agentTraces = [];
  let own, cursors, verifiedMinutes, tokens = 0, output = 0;
  while (ref) {
    if (visited.has(ref)) throw new Error('Circular import receipt');
    visited.add(ref);
    let data;
    if (/^v2\.[a-f0-9]{64}$/.test(ref)) {
      const hash = ref.slice(3);
      const file = path.join(dir, 'import-usage', hash + '.json');
      data = fs.readFileSync(file, 'utf8');
      if (createHash('sha256').update(data).digest('hex') !== hash) throw new Error('Invalid import receipt: ' + file);
    } else if (/^v1\.[A-Za-z0-9_-]+$/.test(ref)) data = Buffer.from(ref.slice(3), 'base64url').toString('utf8');
    else return;
    let chunk;
    try { chunk = JSON.parse(data); } catch { return; }
    if (!Array.isArray(chunk)) return;
    const [bill, items, previous, positions, timing, traces, minutes] = chunk;
    if (verifiedMinutes === undefined && Number.isFinite(minutes)) verifiedMinutes = minutes;
    const money = n => n === null || Number.isFinite(n) && n >= 0;
    const count = n => Number.isSafeInteger(n) && n >= 0;
    if (!money(bill) || !Array.isArray(items)) return;
    if (timing != null) {
      if (!Array.isArray(timing)) return;
      for (const entry of timing) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) return;
        if (!entry[1].every(r => Array.isArray(r) && r.length === 2 && r.every(Number.isSafeInteger) && r[0] < r[1])) return;
        agentWork.set(entry[0], (agentWork.get(entry[0]) || []).concat(entry[1]));
      }
    }
    if (traces != null) {
      if (!Array.isArray(traces) || !traces.every(trace => Array.isArray(trace?.times) && trace.times.every(Number.isSafeInteger)
        && Array.isArray(trace.anchors) && trace.anchors.every(
          anchor => Array.isArray(anchor) && typeof anchor[0] === 'string' && Number.isSafeInteger(anchor[1])))) return;
      for (const trace of traces) agentTraces.push(trace);
    }
    if (visited.size === 1) { own = bill; cursors = positions; }
    for (const item of items) {
      if (typeof item === 'string') {
        if (!merged.has(item)) merged.set(item, item);
        continue;
      }
      if (!Array.isArray(item) || item.length !== 4 || typeof item[0] !== 'string'
        || !count(item[1]) || !count(item[2]) || !money(item[3])) return;
      tokens += item[1];
      output += item[2];
      // Validate the full chain, but count a shared receipt only once across snapshots.
      if (counted?.has(ref)) continue;
      const prior = merged.get(item[0]);
      if (Array.isArray(prior)) {
        prior[1] += item[1]; prior[2] += item[2];
        prior[3] = prior[3] === null || item[3] === null ? null : prior[3] + item[3];
      } else merged.set(item[0], item);
    }
    ref = previous;
  }
  const totals = rowUsage(raw);
  if (!totals || tokens > totals.tokens || output > totals.output) return;
  if (counted) for (const ref of visited) counted.add(ref);
  const timeMatches = verifiedMinutes === totals.minutes;
  const items = [...merged.values()];
  const receipts = [...visited].filter(r => r.startsWith('v2.')).map(r => r.slice(3));
  if (session && tokens < totals.tokens) {
    const extra = [];
    for (const [id, message] of session.messages) {
      if (merged.has(id)) continue;
      const item = usageItem(id, message);
      extra.push(item);
      tokens += item[1];
      output += item[2];
      if (tokens >= totals.tokens) break;
    }
    if (tokens === totals.tokens && output === totals.output) return { own: savedCost(raw), items: items.concat(extra), agentWork, agentTraces, timeMatches, receipts };
  }
  return { own, items, cursors, tokens, output, agentWork, agentTraces, timeMatches, receipts };
}

function matchedUsage(messages, billed, prior, target) {
  const added = [], updates = [];
  let tokens = prior.tokens, output = prior.output;
  for (const [id, message] of messages) {
    const old = billed.get(id);
    const item = usageItem(id, message);
    if (old === undefined) {
      added.push(item); tokens += item[1]; output += item[2];
    } else if (Array.isArray(old)) {
      item[1] = Math.max(0, item[1] - old[1]);
      item[2] = Math.max(0, item[2] - old[2]);
      item[3] = old[3] === null || item[3] === null ? null : Math.max(0, item[3] - old[3]);
      if (item[1] || item[2]) updates.push(item);
    }
  }
  if (tokens !== target.tokens || output !== target.output) {
    for (const item of updates) { added.push(item); tokens += item[1]; output += item[2]; }
  }
  if (tokens === target.tokens && output === target.output) return added;
}

// Live writes extend a resumed task's receipt while its transcript is still available.
// The new file records only the increment, so earlier reply histories are not copied on every turn.
function liveReceipt({ file, row, transcript, agentId, turnDurationMs }, priorRow) {
  if (path.basename(transcript) !== sessionOf(row) + '.jsonl') return;
  const dir = path.dirname(file);
  const target = rowUsage(row);
  const prior = readReceipt(priorRow, dir);
  if (!target || !prior || target.tokens < prior.tokens) return;
  const previous = rowUsage(priorRow);
  const addedMs = Math.round((target.minutes - previous.minutes) * 60000);
  const mainTurns = target.turns - previous.turns;
  const checkTime = prior.timeMatches && (addedMs > 0 || mainTurns > 0 || (agentId && Number.isFinite(turnDurationMs) && turnDurationMs >= 0));
  const billed = new Map(prior.items.map(i => [typeof i === 'string' ? i : i[0], i]));
  // Each snapshot rounds to 0.1 minute. Their difference can be off by less than six seconds.
  const fits = duration => Number.isFinite(duration) && duration >= 0 && Math.abs(duration - addedMs) < 6000;
  let mainMs, mainTiming;
  if (target.tokens === prior.tokens && !checkTime) return;

  const agentTurns = [];
  const messages = new Map(), cursors = { ...prior.cursors };
  const collect = (name, filename) => {
    const source = { previous: prior.cursors?.[name] };
    const records = readRecords(filename, source);
    collectUsage(messages, records);
    if (checkTime) {
      if (name === 'main') {
        if (mainTurns > 0) {
          mainTiming = sessionInfo(records, promptRule(records), billed);
          if (mainTiming?.turns !== mainTurns) mainTiming = null;
          if (!agentId && mainTurns === 1 && Number.isFinite(turnDurationMs)) mainMs = turnDurationMs;
          else if (mainTiming) mainMs = mainTiming.agentMs;
        }
      } else if (!fits(mainMs) && (!agentId || name === `agent-${agentId}.jsonl`)) {
        collectAgentTurns(agentTurns, source.previous ? readRecords(filename) : records, name);
      }
    }
    if (source.cursor) cursors[name] = source.cursor;
    else delete cursors[name];
  };
  let added;
  try {
    if (!agentId) {
      collect('main', transcript);
      added = matchedUsage(messages, billed, prior, target);
    }
    // A worker can already be logging tokens while another completion is being saved.
    // Read only the completing worker. Keep the other files' cursors for their own events.
    if (agentId || !added || (checkTime && !fits(mainMs))) {
      const sub = path.join(path.dirname(transcript), sessionOf(row), 'subagents');
      for (const entry of fs.readdirSync(sub, { withFileTypes: true })) {
        if (entry.isFile() && /^agent-.*\.jsonl$/.test(entry.name) && (!agentId || entry.name === `agent-${agentId}.jsonl`)) {
          collect(entry.name, path.join(sub, entry.name));
        }
      }
      added = matchedUsage(messages, billed, prior, target);
    }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (added) {
    const stats = { own: savedCost(row), items: added };
    if (fits(mainMs)) {
      stats.agentMs = target.minutes * 60000;
      if (mainTiming && fits(mainTiming.agentMs)) {
        stats.agentWork = mainTiming.agentWork;
        stats.agentTraces = mainTiming.agentTraces;
      }
    }
    if (agentTurns.length) {
      const booked = new Map(prior.agentWork);
      for (const id of billed.keys()) if (!booked.has(id)) booked.set(id, null);
      if (mainTiming) for (const [id, ranges] of mainTiming.agentWork) {
        if (booked.get(id) !== null) booked.set(id, (booked.get(id) || []).concat(ranges));
      }
      const { earned, history } = unpaidAgentTime(agentTurns, booked, [...prior.agentTraces, ...(mainTiming?.agentTraces || [])]);
      let measured = 0;
      for (const ranges of earned.values()) measured += rangeMs(ranges);
      if ((measured > 0 || (agentId && turnDurationMs === 0)) && fits((mainMs ?? 0) + measured)) {
        stats.agentMs = target.minutes * 60000;
        stats.agentWork = new Map(mainTiming?.agentWork);
        stats.agentTraces = new Set(mainTiming?.agentTraces);
        for (const turn of agentTurns) for (const id of turn.anchors.keys()) {
          if (!billed.has(id) && !stats.agentWork.has(id)) stats.agentWork.set(id, []);
        }
        for (const [id, ranges] of earned) {
          stats.agentWork.set(id, (stats.agentWork.get(id) || []).concat(ranges));
          for (const { trace } of history.get(id) || []) stats.agentTraces.add(trace);
        }
      }
    }
    if (!added.length && stats.agentMs === undefined) return;
    return saveReceipt(dir, stats, importUsageRef(priorRow), cursors);
  }
}

function planRows(sessions, recorded, best, dir) {
  const planned = new Map();
  if (sessions.every(s => alreadyRecorded(recorded, s.id))) return planned;
  const pricing = [];
  const paid = new Map(), booked = new Map(), savedTraces = [];
  function account(id, info, items, raw) {
    const stats = { ...info, tokens: 0, output: 0, estimate: 0 };
    if (raw !== undefined) {
      for (const trace of info.agentTraces || []) savedTraces.push(trace);
      for (const [key, ranges] of info.agentWork || []) {
        if (info.timeMatches === false || booked.get(key) === null) booked.set(key, null);
        else booked.set(key, (booked.get(key) || []).concat(ranges));
      }
    }
    for (const item of items) {
      if (typeof item === 'string') continue;
      const [key, tokens, output, price] = item;
      // Old receipts identify the reply but cannot prove how much of its time was saved.
      if (raw !== undefined && !info.agentWork?.has(key)) booked.set(key, null);
      stats.tokens += tokens;
      stats.output += output;
      stats.estimate = price === null || stats.estimate === null ? null : stats.estimate + price;
      const prior = paid.get(key) || [0, 0, 0];
      paid.set(key, [prior[0] + tokens, prior[1] + output, prior[2] === null || price === null ? null : prior[2] + price]);
    }
    stats.cost = Math.max(stats.own || 0, stats.estimate || 0) || null;
    const saved = raw === undefined ? undefined : savedCost(raw);
    pricing.push({ stats, saved, items, prices: new Map(), sharedPrice: 0, covered: 0 });
    if (raw === undefined) {
      stats.items = items;
      planned.set(id, stats);
    }
  }
  const olderRows = new Map();
  const byId = new Map(sessions.map(s => [s.id, s]));
  for (const [id, raw] of recorded) {
    for (const row of ledgerRows(raw)) {
      const receipt = readReceipt(row, dir, byId.get(id));
      if (receipt) account(id, receipt, receipt.items, row);
      else olderRows.set(id, olderRows.has(id) ? olderRows.get(id) + '\n' + row : row);
    }
  }
  const legacy = [];
  for (const session of sessions) {
    const raw = olderRows.get(session.id) ?? olderRows.get(session.id.slice(0, 8));
    if (raw === undefined) continue;
    const prefix = savedPrefix(session, raw);
    if (prefix) account(session.id, prefix, prefix.items, raw);
    else legacy.push(session);
  }
  // Establish which main intervals each row actually owns before charging worker copies.
  const pending = [...legacy, ...sessions.filter(s => !alreadyRecorded(recorded, s.id))];
  const claimed = new Set(paid.keys()), prepared = new Map();
  for (const session of pending) {
    const dropped = new Set();
    for (const id of session.messages.keys()) {
      if (claimed.has(id)) dropped.add(id);
      claimed.add(id);
    }
    const result = prepareSession(session, dropped);
    prepared.set(session, result);
    if (!result.info) continue;
    for (const [id, ranges] of result.info.agentWork) {
      if (booked.get(id) !== null) booked.set(id, (booked.get(id) || []).concat(ranges));
    }
    for (const trace of result.info.agentTraces) savedTraces.push(trace);
  }
  const { earned, history } = unpaidAgentTime(sessions.flatMap(s => s.agentTurns), booked, savedTraces);
  for (const session of pending) {
    const raw = olderRows.get(session.id) ?? olderRows.get(session.id.slice(0, 8));
    const base = prepared.get(session);
    const items = [];
    let extra;
    const agentWork = new Map(base.info?.agentWork), agentTraces = new Set(base.info?.agentTraces);
    let agentMs = 0;
    function bookTime(id, alreadyPaid) {
      const ranges = earned.get(id);
      if (!alreadyPaid || ranges?.length) {
        agentWork.set(id, (agentWork.get(id) || []).concat(ranges || []));
        if (ranges) agentMs += rangeMs(ranges);
        for (const { trace } of history.get(id) || []) agentTraces.add(trace);
      }
      earned.delete(id);
    }
    for (const [id, message] of session.messages) {
      const item = usageItem(id, best.get(id));
      const prior = paid.get(id);
      bookTime(id, prior);
      if (!prior) { items.push(item); continue; }
      item[1] = Math.max(0, item[1] - prior[0]);
      item[2] = Math.max(0, item[2] - prior[1]);
      item[3] = item[3] === null || prior[2] === null ? null : Math.max(0, item[3] - prior[2]);
      if (item[1] || item[2] || item[3] > 1e-10 || agentWork.get(id)?.length) {
        items.push(item);
        extra ??= message;
      } else items.push(id);
    }
    for (const turn of session.agentTurns) {
      for (const [id, end] of turn.anchors) {
        if (session.messages.has(id) || (agentWork.has(id) && !earned.has(id))) continue;
        if (earned.has(id)) extra ??= { lastMs: end };
        bookTime(id, booked.has(id));
      }
    }
    const info = retainedInfo(session, base, extra);
    if (info) {
      info.agentMs += agentMs;
      info.agentWork = agentWork;
      info.agentTraces = agentTraces;
      account(session.id, info, items, raw);
    }
  }
  coverSharedPrices(pricing);
  for (const row of pricing.values()) {
    if (row.saved === undefined && row.sharedPrice > 0) row.stats.cost = row.base + Math.max(0, row.sharedPrice - row.covered);
  }
  return planned;
}

function savedCost(csv) {
  // cost_usd follows the first four CSV fields. A quoted task title may include commas and newlines.
  const costField = /^(?:(?:"(?:[^"]|"")*"|[^",]*),){4}("?)([^",]*)\1(?:,|$)/;
  let total = 0;
  for (const row of ledgerRows(csv)) {
    const raw = costField.exec(row)?.[2].trim();
    const cost = raw ? Number(raw) : NaN;
    if (!Number.isFinite(cost) || cost < 0) return null;
    total += cost;
  }
  return total;
}

function recordedSessions(dir, current, existing = '') {
  const have = new Map();
  function collect(csv) {
    for (const row of ledgerRows(csv)) {
      const id = sessionOf(row);
      have.set(id, have.has(id) ? have.get(id) + '\n' + row : row);
    }
  }
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.csv')) continue;
    const file = path.join(dir, name);
    if (file === current) { collect(existing); continue; }
    try {
      if (fs.statSync(file).isFile()) collect(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return have;
}

// Publish the owner before dependent forks so a failed project write can be retried.
function writeStages(sessions, planned) {
  const stages = [];
  const order = new Map();
  for (const s of sessions) {
    if (!planned.has(s.id)) continue;
    const items = planned.get(s.id).items;
    let stage = 0;
    for (const item of items) {
      if (typeof item === 'string' && order.has(item)) stage = Math.max(stage, order.get(item) + 1);
    }
    for (const item of items) if (Array.isArray(item)) order.set(item[0], stage);
    const projects = stages[stage] ??= new Map();
    if (!projects.has(s.file)) projects.set(s.file, []);
    projects.get(s.file).push(s);
  }
  return stages;
}

function run() {
  const root = path.join(getClaudeDir(), 'projects');
  const roots = new Map();
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch (e) { return { sessions: 0, added: 0 }; }
  const sources = new Map();
  for (const dir of dirs) {
    let files = [];
    try { files = fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.jsonl')); } catch (e) { continue; }
    for (const file of files) {
      const p = path.join(root, dir, file);
      let head = '';
      let fd;
      try {
        fd = fs.openSync(p, 'r');
        const buf = Buffer.alloc(65536);
        head = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
      } catch (e) { continue; } finally { if (fd !== undefined) fs.closeSync(fd); }
      let cwd;
      try {
        const first = JSON.parse(head.split('\n', 1)[0]);
        if (typeof first.cwd === 'string') cwd = first.cwd;
      } catch (e) {}
      if (temporary(cwd)) continue;
      const id = file.slice(0, -'.jsonl'.length);
      if (!sources.has(id)) sources.set(id, []);
      sources.get(id).push({ cwd, p, sub: path.join(root, dir, id, 'subagents') });
    }
  }
  const loaded = [];
  for (const [id, copies] of sources) {
    const session = readSession(id, copies);
    if (!session) continue;
    session.project = projectOf(session.cwd, roots);
    session.file = session.project.replace(/[^\w.-]/g, '_') + '.csv';
    loaded.push(session);
  }
  // Commit owners before any fork that depends on them, including across project files.
  // A fork can copy the parent's first timestamp too. A strict subset of its replies belongs first.
  loaded.sort((a, b) => a.start - b.start || a.messages.size - b.messages.size || (a.id < b.id ? -1 : 1));
  const best = combinedMessages(loaded);
  const dir = ledgerDir();
  fs.mkdirSync(dir, { recursive: true });
  if (!loaded.length) return { sessions: 0, added: 0 };
  let added = 0;
  let changed;
  do {
    const recorded = recordedSessions(dir);
    const planned = planRows(loaded, recorded, best, dir);
    changed = false;
    for (const projects of writeStages(loaded, planned)) {
      for (const [name, batch] of projects) {
        const rows = batch.map(s => {
          const stats = planned.get(s.id);
          return csvRow(s.id, s.project, stats) + ',' + saveReceipt(dir, stats);
        });
        const file = path.join(dir, name);
        let inserted = 0;
        updateLedger(file, existing => {
          const have = recordedSessions(dir, file, existing);
          // Another importer or the live hook can claim a reply while we calculate outside the lock.
          changed = have.size !== recorded.size;
          for (const [id, rows] of have) {
            if (recorded.get(id) !== rows) { changed = true; break; }
          }
          if (changed) return null;
          const merged = mergeRows(existing, rows, have.keys());
          inserted = merged.added;
          return inserted ? merged.text : null;
        });
        if (changed) break;
        added += inserted;
        for (const row of rows) recorded.set(sessionOf(row), row);
      }
      if (changed) break;
    }
  } while (changed);
  return { sessions: loaded.length, added };
}

module.exports = { projectOf, workerLog, workerLogs, workerStats, workerReceipt, paidReplies, tokenCount, combinedMessages, collectToolWaits, startsTurn, human, fromSdk, CSV_HEADER, PRICES, replyCost, sessionStats, csvRow, mergeRows, readRecords, liveReceipt, run };

if (require.main === module) {
  const { sessions, added } = run();
  if (added) {
    require('./band/threads').indexThreads(ledgerDir(), path.join(getClaudeDir(), 'projects'))
      .catch(e => process.stderr.write('Board metadata unavailable: ' + e.message + '\n'));
  }
  process.stdout.write(`ponytail band import: ${sessions} past sessions found, ${added} new rows in the board.\n`);
}
