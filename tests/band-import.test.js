#!/usr/bin/env node
// Past sessions into the band's board: numbers per session, prices, the CSV the band reads.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const { CSV_HEADER, replyCost, sessionStats, csvRow, mergeRows, run } = require('../hooks/ponytail-band-import');

// The import writes the band's own columns.
const metrics = fs.readFileSync(path.join(root, 'hooks', 'band', 'metrics.ts'), 'utf8');
assert.equal(CSV_HEADER, /export const CSV_HEADER = '([^']+)'/.exec(metrics)[1], 'import and band must write the same CSV columns');

// Prices per reply: the official table, Haiku 5.5's long-prompt tier, unknown and fast replies left out.
assert.equal(replyCost('claude-opus-5-5', { input_tokens: 1e6, output_tokens: 1e6 }), 24);
assert.equal(replyCost('claude-opus-5-5', { cache_read_input_tokens: 1e6, cache_creation: { ephemeral_5m_input_tokens: 1e6, ephemeral_1h_input_tokens: 1e6 } }), 0.2 + 5 + 8);
assert.equal(replyCost('claude-haiku-4-5-20251001', { input_tokens: 1e6 }), 1, 'a dated model id is the same model');
assert.equal(replyCost('claude-haiku-5-5', { input_tokens: 100000 }), 0.01, 'up to 100,000 prompt tokens: the short price');
assert.equal(replyCost('claude-haiku-5-5', { input_tokens: 200000 }), 0.1, 'over 100,000 prompt tokens: the long price');
assert.equal(replyCost('claude-opus-5-5', { output_tokens: 0, server_tool_use: { web_search_requests: 3 } }), 0.03);
assert.equal(replyCost('claude-unknown-9', { input_tokens: 1 }), null);
assert.equal(replyCost('claude-opus-5-5', { input_tokens: 1, speed: 'fast' }), null);

// A session: two typed prompts, a reply repeated per content block, a tool round trip, a subagent.
const at = s => `2026-10-01T10:${s}Z`;
const prompt = (t, text) => ({ type: 'user', timestamp: at(t), origin: { kind: 'human' }, message: { content: text } });
const reply = (t, id, usage, model = 'claude-opus-5-5') => ({ type: 'assistant', timestamp: at(t), message: { id, model, usage } });
const tool = t => ({ type: 'user', timestamp: at(t), message: { content: [{ type: 'tool_result' }] } });
const u = (input, output) => ({ input_tokens: input, output_tokens: output });
const records = [
  { type: 'user', timestamp: at('00:00'), message: { content: '<command-name>/ponytail</command-name>' } },
  prompt('00:00', 'Fix the cart totals\nplease'),
  reply('00:10', 'm1', u(1000, 100)),
  reply('00:10', 'm1', u(1000, 100)),
  tool('00:20'),
  reply('01:00', 'm2', u(2000, 200)),
  prompt('10:00', 'and the tax'),
  reply('10:30', 'm3', u(3000, 300)),
  prompt('20:00', 'thanks, that is all'),
];
const sub = [reply('00:15', 's1', u(500, 50), 'claude-haiku-5-5'), reply('00:15', 's1', u(500, 50), 'claude-haiku-5-5')];
const s = sessionStats(records, sub, 'abcd1234-0000');
assert.equal(s.turns, 2, 'only prompts the model answered are turns');
assert.equal(s.agentMs, 60000 + 30000, 'agent time runs from each prompt to its last reply or tool result');
assert.equal(s.tokens, 1100 + 2200 + 3300 + 550, 'each message counts once, subagents included');
assert.equal(s.output, 650);
assert.equal(s.name, 'Fix the cart totals');
assert.equal(s.model, 'claude-opus-5-5');
const est = (6000 * 4 + 600 * 20) / 1e6 + (500 * 0.1 + 50 * 0.5) / 1e6;
assert.ok(Math.abs(s.cost - est) < 1e-9, 'without an own total the estimate is the cost');

// Claude Code's own total, when final, wins over a lower estimate; a stale $0 never does.
const owned = sessionStats([...records, { type: 'cost-state', sessionId: 'abcd1234-0000', totalCostUSD: 1.5 }], sub, 'abcd1234-0000');
assert.equal(owned.cost, 1.5);
const zero = sessionStats([...records, { type: 'cost-state', sessionId: 'abcd1234-0000', totalCostUSD: 0 }], sub, 'abcd1234-0000');
assert.ok(Math.abs(zero.cost - est) < 1e-9);
const early = sessionStats([records[1], { type: 'cost-state', sessionId: 'abcd1234-0000', totalCostUSD: 9 }, ...records.slice(2)], sub, 'abcd1234-0000');
assert.ok(Math.abs(early.cost - est) < 1e-9, 'a total written before later replies is not final');
assert.equal(sessionStats([...records, { type: 'custom-title', customTitle: 'Cart totals' }]).name, 'Cart totals', 'the sidebar name wins');

// A copied reply counts once regardless of which transcript supplies the complete counters or billing details.
const splitUsage = { ...u(10, 5), cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 } };
const searchUsage = { ...u(10, 5), cache_creation_input_tokens: 100, server_tool_use: { web_search_requests: 3 } };
const allWrites = { cache_creation_input_tokens: 10000 };
const partialWrites = { ...allWrites, cache_creation: { ephemeral_5m_input_tokens: 1000 } };
const lateOutput = { cache_creation: { ephemeral_5m_input_tokens: 10000 }, output_tokens: 100 };
for (const [a, b, tokens, output, cost] of [
  [splitUsage, searchUsage, 115, 5, replyCost('claude-opus-5-5', { ...splitUsage, server_tool_use: searchUsage.server_tool_use })],
  [allWrites, partialWrites, 10000, 0, 0.05],
  [{ ...allWrites, output_tokens: 1 }, lateOutput, 10100, 100, 0.052],
  [u(12, 1), u(10, 3), 13, 3, replyCost('claude-opus-5-5', u(10, 3))],
]) {
  for (const [main, copy] of [[a, b], [b, a]]) {
    const stats = sessionStats([prompt('00:00', 'Cache'), reply('00:10', 'one', main)], [reply('00:10', 'one', copy)]);
    assert.deepEqual([stats.tokens, stats.output, stats.cost], [tokens, output, cost]);
  }
}

// A session reopened a day later with a slash command: a new turn, and the day between is not work.
const later = sessionStats([...records,
  { type: 'user', timestamp: '2026-10-02T10:00:00Z', message: { content: '<command-name>/ponytail</command-name>' } },
  { type: 'user', timestamp: '2026-10-02T10:00:00Z', isMeta: true, message: { content: [{ type: 'text', text: 'skill body' }] } },
  { type: 'assistant', timestamp: '2026-10-02T10:00:05Z', message: { id: 'm9', model: 'claude-opus-5-5', usage: u(10, 1) } },
]);
assert.equal(later.turns, 3, 'the slash command the model answered is a turn');
assert.equal(later.agentMs, 60000 + 30000 + 5000, 'only the 5 seconds of work count, not the day before');

// A permission prompt left open for hours inside a turn is not work either.
const waited = sessionStats([prompt('00:00', 'deploy it'), reply('00:10', 'w1', u(1, 1)),
  { ...tool('00:20'), timestamp: '2026-10-01T15:00:20Z' }, { ...reply('00:00', 'w2', u(1, 1)), timestamp: '2026-10-01T15:00:30Z' }]);
assert.equal(waited.agentMs, 10000 + 10000, 'the five hours waiting for approval drop out');

// Unmarked interactive history uses the same metrics as a marked session.
const legacy = records.map(({ origin, turnOrigin, ...record }) => record);
const sdk = legacy.map(record => ({ ...record, entrypoint: 'sdk-cli' }));
assert.equal(sessionStats(sdk), null);
assert.deepEqual(sessionStats(legacy, sub), sessionStats(records, sub));
assert.equal(sessionStats([...legacy, { type: 'system', entrypoint: 'sdk-cli' }]), null);
const cliPrompt = { ...legacy[1], entrypoint: 'cli' };
const sdkPrompt = { ...legacy[1], entrypoint: 'sdk-cli', message: { content: 'SDK follow-up' } };
for (const mixed of [[cliPrompt, records[2], sdkPrompt, records[5]], [sdkPrompt, records[5], cliPrompt, records[2]]]) {
  const stats = sessionStats(mixed);
  assert.equal(stats?.name, 'Fix the cart totals', 'resuming through the SDK preserves the interactive session');
  assert.equal(stats.tokens, 3300, 'usage covers the whole imported session');
}

assert.equal(sessionStats([...legacy, { type: 'user', origin: { kind: 'automation' } }]), null);
for (const ignored of [tool('00:00'), { ...legacy[1], isMeta: true }, { ...legacy[1], isSidechain: true }]) {
  assert.equal(sessionStats([ignored, records[2]]), null);
}

// CSV: the band's format, an older header replaced, a recorded session never imported twice.
const row = csvRow('abcd1234-0000', 'shop', s);
assert.ok(row.startsWith(`abcd1234-0000-${s.startedMs},`) && row.endsWith(',import,claude-opus-5-5'));
const withCR = csvRow('abcd1234-0000', 'shop', { ...s, name: 'previous\rtitle' });
assert.ok(withCR.includes(',"previous\rtitle",'));
const old = 'key,started,project,name\nabcd1234-1,2026-10-01 10:00,shop,Live\n';
const merged = mergeRows(old, [row, csvRow('ffff0000-0000', 'shop', s)]);
assert.equal(merged.added, 1);
assert.equal(merged.text.split('\n')[0], CSV_HEADER);
assert.equal(mergeRows('', [row], new Set(['abcd1234'])).added, 0, 'a session in another project file is not imported again');

// End to end: transcripts under CLAUDE_CONFIG_DIR, the ledger under XDG_CONFIG_HOME.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-import-'));
const projects = path.join(temp, 'claude', 'projects', '-work-shop');
const firstId = 'abcd1234-1111-4111-8111-111111111111';
fs.mkdirSync(path.join(projects, firstId, 'subagents'), { recursive: true });
const withCwd = r => ({ ...r, cwd: '/work/shop' });
const worktree = path.join(path.dirname(projects), '-work-shop--claude-worktrees-brave-otter');
const projectAgents = path.join(projects, firstId, 'subagents');
const treeAgents = path.join(worktree, firstId, 'subagents');
fs.mkdirSync(treeAgents, { recursive: true });
const separateReplies = (rows, session) => rows.map(r => r.message?.id
  ? { ...r, message: { ...r.message, id: session + '-' + r.message.id } } : r);
const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
fs.writeFileSync(path.join(projects, firstId + '.jsonl'), jsonl(records.map(withCwd)));
const treeCwd = '/work/shop/.claude/worktrees/brave-otter';
const largeResult = { ...tool('00:20'), toolResult: 'x'.repeat(70000), cwd: treeCwd };
fs.writeFileSync(path.join(worktree, firstId + '.jsonl'), jsonl([largeResult, records[2], reply('00:25', 'tree-main', u(10, 1))]));
fs.mkdirSync(path.join(projectAgents, 'agent-unreadable.jsonl'));
fs.writeFileSync(path.join(projectAgents, 'agent-shared.jsonl'), jsonl([reply('00:15', 's1', u(500, 1), 'claude-haiku-5-5'), reply('00:20', 'project-only', u(20, 2))]));
fs.writeFileSync(path.join(treeAgents, 'agent-shared.jsonl'), jsonl([sub[0], reply('00:25', 'tree-only', u(30, 3))]));
fs.writeFileSync(path.join(treeAgents, 'agent-z.jsonl'), jsonl([reply('00:25', 's2', u(7000, 700))]));
fs.writeFileSync(path.join(projects, 'beef0000-1111.jsonl'), jsonl(sdk.map(withCwd)));
// A partial unmarked copy must not turn a marked automated session into a legacy session.
for (const [unmarked, marked] of [[projects, worktree], [worktree, projects]]) {
  const name = unmarked === projects ? 'auto-project.jsonl' : 'auto-worktree.jsonl';
  fs.writeFileSync(path.join(unmarked, name), jsonl(legacy.map(withCwd)));
  fs.writeFileSync(path.join(marked, name), jsonl([withCwd({ type: 'user', turnOrigin: 'automation' })]));
}
const env = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
process.env.CLAUDE_CONFIG_DIR = path.join(temp, 'claude');
process.env.XDG_CONFIG_HOME = path.join(temp, 'config');
try {
  assert.deepEqual(run(), { sessions: 1, added: 1 }, 'the typed session is imported, the automated one is not');
  const ledger = path.join(temp, 'config', 'ponytail', 'band', 'shop.csv');
  const csv = fs.readFileSync(ledger, 'utf8');
  assert.equal(csv.split('\n')[0], CSV_HEADER, 'a desktop worktree counts for its repo');
  assert.ok(csv.includes(',shop,Fix the cart totals,'));
  const row = csv.split('\n')[1].split(',');
  // The main copies share m1 and the agent copies share s1. Each also has unique replies.
  assert.equal(csv.trimEnd().split('\n').length, 2, 'one row for the full session ID');
  assert.equal(Number(row[CSV_HEADER.split(',').indexOf('tokens_total')]), s.tokens + 11 + 22 + 33 + 7700);
  assert.equal(Number(row[CSV_HEADER.split(',').indexOf('tokens_output')]), s.output + 1 + 2 + 3 + 700);
  assert.equal(Number(row[CSV_HEADER.split(',').indexOf('cost_usd')]),
    Number((s.cost + replyCost('claude-opus-5-5', u(7060, 706))).toFixed(2)));
  assert.deepEqual(run(), { sessions: 1, added: 0 }, 'a second import adds nothing');
  assert.equal(fs.readFileSync(ledger, 'utf8'), csv);

  // A second UUID with the same prefix and start time is its own session.
  const secondId = 'abcd1234-2222-4222-8222-222222222222';
  fs.writeFileSync(path.join(worktree, secondId + '.jsonl'), jsonl(separateReplies(records, secondId).map(r => ({ ...r, cwd: treeCwd }))));
  fs.writeFileSync(path.join(projects, secondId + '.jsonl'), jsonl(separateReplies([withCwd(records[1]), records[2],
    { type: 'cost-state', sessionId: secondId, totalCostUSD: 1.5 }], secondId)));

  assert.deepEqual(run(), { sessions: 2, added: 1 });
  const both = fs.readFileSync(ledger, 'utf8');
  assert.ok(both.startsWith(csv));
  const secondRow = both.slice(csv.length).trimEnd().split(',');
  assert.equal(secondRow[0], `${secondId}-${s.startedMs}`);
  assert.equal(secondRow[2], 'shop', 'a desktop worktree is filed under its project');
  assert.equal(Number(secondRow[4]), 1.5, 'the shorter copy can have the only final cost');
  assert.deepEqual(run(), { sessions: 2, added: 0 });
  assert.equal(fs.readFileSync(ledger, 'utf8'), both);

  // The live hook can finish in a worktree file just before the importer gets the directory lock.
  const liveDir = path.join(temp, 'live-first', 'ponytail', 'band');
  process.env.XDG_CONFIG_HOME = path.join(temp, 'live-first');
  const mkdtemp = fs.mkdtempSync;
  fs.mkdtempSync = (...args) => {
    fs.mkdtempSync = mkdtemp;
    const { upsertLedger } = require('../hooks/band/ledger');
    upsertLedger(path.join(liveDir, 'brave-otter.csv'), CSV_HEADER, 'abcd1234-live', 'abcd1234-live,kept');
    return mkdtemp(...args);
  };
  try {
    assert.deepEqual(run(), { sessions: 2, added: 0 }, 'the old worktree prefix still suppresses ambiguous imports');
    assert.deepEqual(fs.readdirSync(liveDir).filter(name => name.endsWith('.csv')), ['brave-otter.csv']);
  } finally {
    fs.mkdtempSync = mkdtemp;
  }

  process.env.XDG_CONFIG_HOME = path.join(temp, 'config');
  const legacyId = 'feed0000-1111';
  const legacyFile = legacyId + '.jsonl';
  fs.writeFileSync(path.join(projects, legacyFile), jsonl(separateReplies(legacy, legacyId).map(withCwd)));
  assert.deepEqual(run(), { sessions: 3, added: 1 }, 'a single legacy transcript is imported');
  const all = fs.readFileSync(ledger, 'utf8');
  assert.ok(all.startsWith(both));
  assert.equal(all.slice(both.length).trimEnd(), csvRow(legacyId, 'shop', sessionStats(legacy)));
  fs.writeFileSync(path.join(worktree, legacyFile), jsonl(separateReplies(legacy, legacyId).map(r => ({ ...r, cwd: treeCwd }))));
  assert.deepEqual(run(), { sessions: 3, added: 0 }, 'adding a worktree copy does not duplicate the legacy session');
  assert.equal(fs.readFileSync(ledger, 'utf8'), all);

  for (const [cli, automated] of [[projects, worktree], [worktree, projects]]) {
    const id = cli === projects ? 'cafe0001-1111' : 'cafe0002-1111';
    fs.writeFileSync(path.join(cli, id + '.jsonl'), jsonl(separateReplies([withCwd(cliPrompt), records[2]], id)));
    fs.writeFileSync(path.join(automated, id + '.jsonl'), jsonl(separateReplies([withCwd(sdkPrompt), records[5]], id)));
  }
  assert.deepEqual(run(), { sessions: 5, added: 2 }, 'an explicit CLI prompt survives SDK evidence in either copy');
  const mixedRows = fs.readFileSync(ledger, 'utf8').slice(all.length).trimEnd().split('\n');
  for (const row of mixedRows) {
    const cells = row.split(',');
    assert.equal(cells[3], 'Fix the cart totals');
    assert.equal(Number(cells[7]), 3300);
  }
} finally {
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(temp, { recursive: true, force: true });
}

// The importer writes one row per session, with copied replies counted in the earlier session only.
// A fork copies the parent's replies, same ids and timestamps. Count each reply in one session.
const forkUsage = u(1000, 110);
const parentRecs = [prompt('00:00', 'first'), reply('00:10', 'a1', forkUsage), reply('00:10', 'a2', forkUsage)];
const forkRecs = [...parentRecs, prompt('00:10', 'second'), reply('00:20', 'b1', forkUsage)];
const forkTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-import-fork-'));
const forkProjects = path.join(forkTemp, 'claude', 'projects', '-work-shop');
fs.mkdirSync(forkProjects, { recursive: true });
const forkCwd = r => ({ ...r, cwd: '/work/shop' });
const writeSession = (id, recs) => fs.writeFileSync(path.join(forkProjects, `${id}.jsonl`), recs.map(forkCwd).map(r => JSON.stringify(r)).join('\n') + '\n');
writeSession('aaaaaaaa-parent', parentRecs);
writeSession('bbbbbbbb-fork', forkRecs);
writeSession('cccccccc-parent', [prompt('00:00', 'older'), reply('00:05', 'p1', forkUsage)]);
writeSession('dddddddd-fork', [prompt('01:00', 'newer'), reply('01:10', 'f1', forkUsage), reply('00:05', 'p1', forkUsage)]);
writeSession('zzzzzzzz-earlier', [prompt('00:00', 'early'), reply('00:10', 'shared', forkUsage)]);
writeSession('00000000-later', [reply('00:10', 'shared', forkUsage), prompt('00:20', 'later'), reply('00:30', 'own', forkUsage)]);
for (const id of ['zzzzzzzz-earlier', '00000000-later']) {
  const subDir = path.join(forkProjects, id, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const usage = id === 'zzzzzzzz-earlier' ? u(1000, 1) : forkUsage;
  fs.writeFileSync(path.join(subDir, 'agent-copied.jsonl'), jsonl([reply('00:10', 'copied-agent', usage)]));
}
const forkEnv = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
process.env.CLAUDE_CONFIG_DIR = path.join(forkTemp, 'claude');
process.env.XDG_CONFIG_HOME = path.join(forkTemp, 'config');
try {
  assert.deepEqual(run(), { sessions: 6, added: 6 });
  const csv = fs.readFileSync(path.join(forkTemp, 'config', 'ponytail', 'band', 'shop.csv'), 'utf8');
  const col = name => CSV_HEADER.split(',').indexOf(name);
  const lines = csv.trim().split('\n').slice(1).map(l => l.split(','));
  const line = id => lines.find(l => l[0].startsWith(`${id}-`));
  const parentLine = line('aaaaaaaa-parent');
  const forkLine = line('bbbbbbbb-fork');
  assert.equal(Number(parentLine[col('tokens_total')]) + Number(forkLine[col('tokens_total')]), 3330);
  assert.equal(Number(parentLine[col('turns')]) + Number(forkLine[col('turns')]), 2);
  assert.equal(parentLine[col('agent_minutes')], '0.2');
  assert.equal(forkLine[col('agent_minutes')], '0.2', 'the fork no longer adds the parent 10s on top of its own');
  assert.equal(forkLine[0], `bbbbbbbb-fork-${Date.parse(at('00:20'))}`);
  const lateLine = line('dddddddd-fork');
  assert.equal(Number(lateLine[col('tokens_total')]), 1110, 'a copied reply after the fork\'s own is not counted');
  assert.equal(lateLine[0], `dddddddd-fork-${Date.parse(at('01:10'))}`);
  assert.equal(Number(line('zzzzzzzz-earlier')[col('tokens_total')]), 2220, 'owner also gets the complete copied subagent usage');
  assert.equal(Number(line('00000000-later')[col('tokens_total')]), 1110);
  assert.deepEqual(run(), { sessions: 6, added: 0 }, 'a second import adds nothing');
  const ledger = path.join(forkTemp, 'config', 'ponytail', 'band', 'shop.csv');
  assert.equal(fs.readFileSync(ledger, 'utf8'), csv);

  // The parent was already imported. A newly discovered fork may sort ahead of it.
  writeSession('00000000-new-fork', [...parentRecs, prompt('01:00', 'third'), reply('01:10', 'c1', forkUsage)]);
  assert.deepEqual(run(), { sessions: 7, added: 1 });
  const appended = fs.readFileSync(ledger, 'utf8');
  assert.ok(appended.startsWith(csv));
  assert.equal(Number(appended.slice(csv.length).split(',')[col('tokens_total')]), 1110);
} finally {
  for (const [k, v] of Object.entries(forkEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(forkTemp, { recursive: true, force: true });
}

console.log('band import checks passed');
