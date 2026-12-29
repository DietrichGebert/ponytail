const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CSV_HEADER, run, sessionStats } = require('../hooks/ponytail-band-import');

const at = time => '2026-10-01T10:' + time + 'Z';
const prompt = (time, content) => ({ type: 'user', timestamp: at(time), origin: { kind: 'human' }, message: { content } });
const reply = (time, id, output = 110, model = 'claude-opus-5-5') => ({
  type: 'assistant', timestamp: at(time), message: { id, model, usage: { input_tokens: 1000, output_tokens: output } },
});
const priced = (time, id, input) => ({
  type: 'assistant', timestamp: at(time), message: { id, model: 'claude-opus-5-5', usage: { input_tokens: input } },
});
const parent = [prompt('00:00', 'Parent'), reply('00:05', 'a1'), reply('00:10', 'a2')];
const child = [...parent, prompt('01:00', 'Child'), reply('01:10', 'b1')];

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-fork-'));
  const env = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  const claude = process.env.CLAUDE_CONFIG_DIR = path.join(temp, 'claude');
  const config = process.env.XDG_CONFIG_HOME = path.join(temp, 'config');
  t.after(() => {
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const dir = path.join(config, 'ponytail', 'band');
  function write(id, records, project = 'shop') {
    const file = path.join(claude, 'projects', project, id + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, records.map(r => JSON.stringify({ ...r, cwd: '/work/' + project })).join('\n') + '\n');
    return file;
  }
  const csv = (project = 'shop') => fs.readFileSync(path.join(dir, project + '.csv'), 'utf8');
  function tokensOnly(minutes) {
    const [{ import_usage, agent_minutes }] = rows();
    const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'import-usage', import_usage.slice(3) + '.json')));
    const legacy = 'v1.' + Buffer.from(JSON.stringify(receipt.slice(0, 2))).toString('base64url');
    fs.writeFileSync(path.join(dir, 'shop.csv'), csv().replace(import_usage, legacy).replace(',' + agent_minutes + ',', ',' + minutes + ','));
  }
  function rows(project) {
    const header = CSV_HEADER.split(',');
    return csv(project).trimEnd().split('\n').slice(1).map(row =>
      Object.fromEntries(row.split(',').map((v, i) => [header[i], v])));
  }
  async function board() {
    await require('../hooks/band/threads').indexThreads(dir, path.join(claude, 'projects'));
    return JSON.parse(fs.readFileSync(path.join(dir, 'board-threads.json'), 'utf8'));
  }
  async function workerSnapshots() {
    const projects = path.join(claude, 'projects'), [row] = rows();
    const restore = () => require('../hooks/band/threads').indexThreads(dir, projects, { key: row.key, restore: true });
    const snapshots = [await restore(), (await board()).aaaa];
    fs.unlinkSync(path.join(dir, 'import-usage', row.import_usage.slice(3) + '.json'));
    snapshots.push((await board()).aaaa);
    fs.writeFileSync(path.join(dir, 'shop.csv'), csv().replace(row.import_usage, '').replace(',import,', ',full,'));
    snapshots.push(await restore());
    return snapshots;
  }
  return { write, rows, csv, dir, board, workerSnapshots, tokensOnly };
}

test('subagent work adds 300 seconds to one main turn, including across transcript copies', async t => {
  const { write, rows, board } = fixture(t);
  const main = [prompt('00:00', 'Delegate'), priced('00:05', 'main-1', 11), priced('00:10', 'main-2', 11)];
  const agent = [{ ...prompt('00:06', 'Investigate'), origin: undefined, isSidechain: true },
    priced('01:40', 'sub-1', 11), priced('05:06', 'sub-2', 11)];
  const stats = sessionStats(main, agent);
  assert.deepEqual([stats.agentMs, stats.tokens, stats.turns], [310000, 44, 1]);

  write('aaaa', main);
  write('aaaa/subagents/agent-worker', agent.slice(0, 2));
  write('aaaa', main, 'tree');
  write('aaaa/subagents/agent-worker', agent, 'tree');
  write('bbbb', [...main, prompt('06:00', 'Continue'), priced('06:10', 'new', 11)]);
  write('bbbb/subagents/agent-copy', agent);
  run();
  assert.deepEqual(rows().map(r => [r.agent_minutes, +r.tokens_total, +r.turns]), [['5.2', 44, 1], ['0.2', 11, 1]]);
  const index = await board();
  const [worker] = index.aaaa.agents;
  assert.deepEqual([worker.tokens, worker.agentMinutes, worker.turns], [22, 5, 1]);
  assert.equal(index.bbbb.agents[0].tokens, null);
});

test('the prompt and tool result measure work even when their reply has no timestamp', t => {
  const { write, rows } = fixture(t);
  const main = [prompt('00:00', 'Delegate'), priced('00:10', 'main', 11)];
  const worker = [prompt('00:20', 'Run tool'), { ...priced('00:20', 'worker', 11), timestamp: undefined },
    { type: 'user', timestamp: at('01:20'), message: { content: [{ type: 'tool_result' }] } }];
  assert.equal(sessionStats(worker).agentMs, 60000);
  const stats = sessionStats(main, [worker, worker]);
  assert.deepEqual([stats.agentMs, stats.tokens, stats.turns], [70000, 22, 1]);
  write('aaaa', main);
  write('aaaa/subagents/agent-worker', worker);
  write('bbbb', [...main, prompt('02:00', 'Fork'), priced('02:10', 'fork', 11)]);
  write('bbbb/subagents/agent-copy', worker);
  run();
  assert.deepEqual(rows().map(r => [r.agent_minutes, +r.tokens_total, +r.turns]), [['1.2', 22, 1], ['0.2', 11, 1]]);
});

test('a worktree copy preserves out-of-order agent events across an idle gap', t => {
  const { write, rows } = fixture(t);
  const agent = [prompt('00:00', 'Work'), priced('40:00', 'first', 1), priced('20:00', 'late-copy', 1), priced('41:00', 'last', 1)];
  write('aaaa', parent);
  write('aaaa/subagents/agent-worker', agent);
  write('aaaa', parent, 'tree');
  write('aaaa/subagents/agent-worker', agent, 'tree');
  run();
  assert.equal(rows()[0].agent_minutes, '1.2');
});

test('the owner gets a tool result only present in the fork and synthetic time counts once', async t => {
  const { write, rows, dir, board } = fixture(t);
  const sub = [prompt('00:06', 'Work'), priced('01:40', 'agent-model', 11)];
  const synthetic = priced('02:00', 'agent-synthetic', 0);
  synthetic.message.model = '<synthetic>';
  write('aaaa', parent);
  write('aaaa/subagents/agent-worker', [...sub, synthetic]);
  write('bbbb', child);
  write('bbbb/subagents/agent-worker', [...sub, synthetic,
    { type: 'user', timestamp: at('05:06'), message: { content: [{ type: 'tool_result' }] } }]);
  run();
  assert.deepEqual(rows().map(r => [r.agent_minutes, +r.turns]), [['5.2', 1], ['0.2', 1]]);
  const older = [rows()[1].key, rows()[1].started, 'old', 'old', 0, 0, 0, 0, 0, '', '', '', '', '', 'full', '', ''];
  fs.writeFileSync(path.join(dir, 'z-old.csv'), CSV_HEADER + '\n' + older.join(',') + '\n');
  const index = await board();
  assert.equal(index.aaaa.agents[0].agentMinutes, 5);
  assert.equal(index.bbbb.agents[0].tokens, null);
});

for (const incremental of [false, true]) {
  test(`an agent's partial fork fills only missing seconds (incremental: ${incremental})`, t => {
    const { write, rows, csv } = fixture(t);
    const started = prompt('00:06', 'Investigate');
    const first = priced('01:40', 'worker-1', 11), last = priced('05:06', 'worker-2', 11);
    write('aaaa', parent);
    write('aaaa/subagents/agent-worker', incremental ? [started, first] : [started, first, last]);
    if (incremental) run();
    const saved = incremental && csv();
    write('bbbb', child);
    const tail = { type: 'user', timestamp: at('05:06'), message: { content: [{ type: 'tool_result' }] } };
    write('bbbb/subagents/agent-copy', incremental ? [started, first, tail] : [started, last]);
    run();
    assert.deepEqual(rows().map(r => r.agent_minutes), incremental ? ['1.7', '3.6'] : ['5.2', '0.2']);
    if (incremental) assert.ok(csv().startsWith(saved));
    assert.equal(run().added, 0);
  });
}

test('a later fork cannot charge the middle of an interval already saved under another reply', t => {
  const { write, rows } = fixture(t);
  const started = prompt('00:06', 'Work'), last = priced('05:06', 'last', 11);
  write('aaaa', parent);
  write('aaaa/subagents/agent-worker', [started, last]);
  run();
  write('bbbb', child);
  write('bbbb/subagents/agent-worker', [started, priced('01:40', 'middle', 11), last]);
  run();
  assert.deepEqual(rows().map(r => r.agent_minutes), ['5.2', '0.2']);
});

for (const incremental of [false, true]) {
  test(`two partial copies of the same agent cover one shared prefix (incremental: ${incremental})`, t => {
    const { write, rows } = fixture(t);
    const start = prompt('00:00', 'Agent'), end = priced('00:30', 'c', 1);
    const file = write('aaaa', parent);
    write('aaaa/subagents/agent-worker', [start, priced('00:10', 'a', 1), end]);
    if (incremental) {
      run();
      fs.unlinkSync(file);
    }
    write('bbbb', child);
    write('bbbb/subagents/agent-copy', [start, priced('00:20', 'b', 1), end]);
    run();
    assert.deepEqual(rows().map(r => r.agent_minutes), ['0.7', '0.2']);
  });
}

for (const incremental of [false, true]) {
  test(`partial forks combine timestamps before excluding idle gaps (incremental: ${incremental})`, t => {
    const { write, rows } = fixture(t);
    const start = prompt('00:00', 'Agent'), end = priced('50:00', 'third', 1);
    const file = write('aaaa', parent);
    write('aaaa/subagents/agent-worker', [start, priced('15:00', 'first', 1), end]);
    if (incremental) { run(); fs.unlinkSync(file); }
    write('bbbb', child);
    write('bbbb/subagents/agent-copy', [start, priced('35:00', 'second', 1), end]);
    run();
    assert.equal(rows().reduce((sum, r) => sum + Math.round(10 * r.agent_minutes), 0), 504);
  });
}

test('a time-only live update preserves coverage when a fork later adds more tool time', t => {
  const { write, rows, dir } = fixture(t);
  const started = [prompt('00:06', 'Worker'), priced('01:40', 'agent-reply', 11)];
  const tool = time => ({ type: 'user', timestamp: at(time), message: { content: [{ type: 'tool_result' }] } });
  const source = write('aaaa', parent);
  write('aaaa/subagents/agent-worker', started);
  run();
  const first = rows()[0];
  const finished = [...started, tool('05:06')];
  write('aaaa/subagents/agent-worker', finished);
  const live = [first.key, first.started, 'shop', 'Resumed A', first.cost_usd, 1, '5.2',
    first.tokens_total, first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
  require('node:child_process').execFileSync(process.execPath, [require.resolve('../hooks/band/ledger')], { input: JSON.stringify({
    file: path.join(dir, 'shop.csv'), header: CSV_HEADER, row: live, key: first.key,
    legacyKey: first.key, restoredKey: first.key, transcript: source, agentId: 'worker',
  }) });
  assert.notEqual(rows()[0].import_usage, first.import_usage);
  fs.unlinkSync(source);
  write('bbbb', child);
  write('bbbb/subagents/agent-worker', finished);
  run();
  assert.deepEqual(rows().map(r => r.agent_minutes), ['5.2', '0.2']);
  write('cccc', [...parent, prompt('06:00', 'Another'), priced('06:10', 'extra-main', 1)]);
  write('cccc/subagents/agent-worker', [...finished, tool('06:06')]);
  run();
  assert.deepEqual(rows().map(r => r.agent_minutes), ['5.2', '0.2', '1.2']);
});

for (const [replyAt, toolAt, minutes, turnDurationMs] of [
  ['07:00', '08:00', '2.7', undefined],
  ['06:02', '07:02', '1.7', 2000],
  ['06:00', '07:00', '1.7', 0],
]) {
  test(`a resumed main turn ending at ${replyAt} preserves timing at ${minutes} ledger minutes`, t => {
    const { write, rows, dir } = fixture(t);
    const started = [prompt('00:06', 'Worker'), priced('01:40', 'agent-reply', 11)];
    const source = write('aaaa', parent);
    write('aaaa/subagents/agent-worker', started);
    run();
    const first = rows()[0];
    const resumed = [...parent, prompt('06:00', 'Resume'), priced(replyAt, 'main-resume', 11)];
    write('aaaa', resumed);
    const live = [first.key, first.started, 'shop', 'Resumed A', first.cost_usd, 2, minutes,
      +first.tokens_total + 11, first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
    require('node:child_process').execFileSync(process.execPath, [require.resolve('../hooks/band/ledger')], { input: JSON.stringify({
      file: path.join(dir, 'shop.csv'), header: CSV_HEADER, row: live, key: first.key,
      legacyKey: first.key, restoredKey: first.key, transcript: source, turnDurationMs,
    }) });
    fs.unlinkSync(source);
    write('bbbb', [...resumed, prompt('08:00', 'Fork'), priced('08:10', 'fork', 11)]);
    write('bbbb/subagents/agent-worker', [...started,
      { type: 'user', timestamp: at('05:06'), message: { content: [{ type: 'tool_result' }] } }]);
    run();
    assert.deepEqual(rows().map(r => r.agent_minutes), [minutes, '3.6']);
    write('cccc', resumed);
    write('cccc/subagents/agent-copy', [...resumed,
      { type: 'user', timestamp: at(toolAt), message: { content: [{ type: 'tool_result' }] } }]);
    run();
    assert.deepEqual(rows().slice(-1).map(r => [r.agent_minutes, +r.turns, +r.tokens_total]), [['1.0', 0, 0]]);
  });
}

for (const workerFirst of [true, false]) {
  test(`a live completion verifies its transcript with another worker running (worker first: ${workerFirst})`, t => {
    const { write, rows, dir } = fixture(t);
    const a = [prompt('01:00', 'A'), priced('02:00', 'reply-a', 11)];
    const b = [prompt('01:00', 'B'), priced('01:30', 'reply-b1', 5), priced('03:00', 'reply-b2', 17)];
    const source = write('aaaa', parent);
    run();
    const first = rows()[0];
    const resumed = [...parent, prompt('04:00', 'Resume'), priced('04:10', 'resumed', 11)];
    write('aaaa/subagents/agent-worker-a', a);
    write('aaaa/subagents/agent-worker-b', b.slice(0, 2));
    function finish(tokens, turns, minutes, turnDurationMs, agentId) {
      const row = [first.key, first.started, 'shop', 'Resumed A', first.cost_usd, turns, minutes, +first.tokens_total + tokens,
        first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
      const before = rows()[0].import_usage;
      require('node:child_process').execFileSync(process.execPath, [require.resolve('../hooks/band/ledger')], { input: JSON.stringify({
        file: path.join(dir, 'shop.csv'), header: CSV_HEADER, row, key: first.key, legacyKey: first.key,
        restoredKey: first.key, transcript: source, agentId, turnDurationMs,
      }) });
      assert.notEqual(rows()[0].import_usage, before);
    }
    if (workerFirst) finish(11, 1, '1.2', 60000, 'worker-a');
    write('aaaa', resumed);
    finish(workerFirst ? 22 : 11, 2, workerFirst ? '1.3' : '0.3', 10000);
    if (!workerFirst) finish(22, 2, '1.3', 60000, 'worker-a');
    write('aaaa/subagents/agent-worker-b', b);
    finish(44, 2, '3.3', 120000, 'worker-b');
    fs.unlinkSync(source);
    write('bbbb', [...resumed, prompt('05:00', 'Fork'), priced('05:10', 'fork', 11)]);
    write('bbbb/subagents/agent-worker-a', [...a,
      { type: 'user', timestamp: at('03:00'), message: { content: [{ type: 'tool_result' }] } }]);
    write('bbbb/subagents/agent-worker-b', b);
    run();
    assert.deepEqual(rows().map(r => [r.agent_minutes, +r.tokens_total, +r.turns]),
      [['3.3', +first.tokens_total + 44, 2], ['1.2', 11, 1]]);
  });
}

test('a resumed import keeps the completed worker duration when its raw clock spans longer', async t => {
  const { write, rows, dir, board } = fixture(t);
  const transcript = write('aaaa', parent);
  run();
  const first = rows()[0];
  const log = [];
  for (const turns of [1, 2]) {
    log.push(prompt('0' + turns + ':00', 'A'), priced('0' + (turns + 1) + ':00', 'extra' + turns, 11));
    write('aaaa/subagents/agent-worker', log);
    const row = [first.key, first.started, 'shop', 'Resume', first.cost_usd, 1, (2 + turns) / 10, +first.tokens_total + 11 * turns,
      first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
    require('node:child_process').execFileSync(process.execPath, [require.resolve('../hooks/band/ledger')], { input: JSON.stringify({
      file: path.join(dir, 'shop.csv'), header: CSV_HEADER, row, key: first.key, restoredKey: first.key, transcript,
      projects: path.dirname(path.dirname(transcript)), agentId: 'worker', turnDurationMs: 6000,
      workers: [{ id: 'worker', started: first.started, turns, tokens: 11 * turns, agentMinutes: turns / 10 }],
    }) });
    const [detail] = (await board()).aaaa.agents;
    assert.deepEqual([detail.agentMinutes, detail.tokens], [turns / 10, 11 * turns]);
  }
});

test('continuing an imported worker keeps its first turn and owns the reply ahead of an equal copy', async t => {
  const { write, rows, dir, board } = fixture(t);
  const transcript = write('aaaa', parent);
  const log = [prompt('01:00', 'A'), priced('02:00', 'old', 11)];
  write('aaaa/subagents/agent-worker', log);
  run();
  const first = rows()[0], before = (await board()).aaaa;
  assert.equal(before.savedKey, first.key);
  log.push(prompt('03:00', 'Continue'), priced('04:00', 'second', 22));
  const original = write('aaaa/subagents/agent-worker', log);
  const row = [first.key, first.started, 'shop', 'Resume', first.cost_usd, 1, '2.2', +first.tokens_total + 22,
    first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
  require('node:child_process').execFileSync(process.execPath, [require.resolve('../hooks/band/ledger')], { input: JSON.stringify({
    file: path.join(dir, 'shop.csv'), header: CSV_HEADER, row, key: first.key, restoredKey: first.key, transcript,
    projects: path.dirname(path.dirname(transcript)), agentId: 'worker', turnDurationMs: 60000,
    workers: [{ id: 'worker', started: first.started, turns: 1, tokens: 22, agentMinutes: 1 }],
  }) });
  write('aaaa/subagents/agent-copy', log);
  const workers = (await board()).aaaa.agents;
  const w = workers.find(w => w.id === 'worker');
  assert.deepEqual([w.tokens, w.agentMinutes, w.turns, w.started], [33, 2, 2, before.agents[0].started]);
  assert.equal(workers.find(w => w.id === 'copy').tokens, null);
  const duplicate = write('aaaa', parent, 'tree');
  const open = fs.openSync, unreadable = new Set();
  const blocked = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (unreadable.has(file)) throw new Error('unreadable main log');
    return open(file, ...args);
  });
  const projects = path.dirname(path.dirname(transcript));
  for (const file of [duplicate, transcript]) {
    unreadable.add(file);
    const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key: first.key, restore: true });
    for (const chat of [restored, (await board()).aaaa]) {
      assert.deepEqual(chat.agents.filter(w => w.started).map(w => [w.id, w.tokens, w.agentMinutes, w.turns]), [['worker', 33, 2, 2]]);
    }
  }
  blocked.mock.restore();
  const partial = write('aaaa/subagents/agent-worker', log.slice(0, 2), 'tree');
  fs.unlinkSync(original);
  assert.equal((await board()).aaaa.agents.find(w => w.id === 'copy').tokens, null);
  fs.unlinkSync(partial);
  assert.equal((await board()).aaaa.agents.find(w => w.id === 'copy').tokens, null);
});

test('a shorter copy cannot reclaim replies after both workers have completed live turns', async t => {
  const { write, rows, dir, board } = fixture(t);
  const transcript = write('aaaa', [prompt('00:00', 'Main'), priced('02:00', 'main', 100)]);
  const old = [prompt('01:00', 'A'), priced('02:00', 'shared', 11)];
  write('aaaa/subagents/agent-a', old);
  run();
  const first = rows()[0], a = (await board()).aaaa.agents[0];
  const b = { id: 'b', started: first.started, turns: 1, tokens: 22, agentMinutes: 1 };
  function finish(agentId, workers, minutes) {
    const tokens = +first.tokens_total - a.tokens + workers.reduce((n, w) => n + w.tokens, 0);
    const row = [first.key, first.started, 'shop', 'Resume', first.cost_usd, 1, minutes, tokens,
      first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
    require('node:child_process').execFileSync(process.execPath, [require.resolve('../hooks/band/ledger')], { input: JSON.stringify({
      file: path.join(dir, 'shop.csv'), header: CSV_HEADER, row, key: first.key, restoredKey: first.key, transcript,
      projects: path.dirname(path.dirname(transcript)), agentId, turnDurationMs: 60000, workers,
    }) });
  }
  write('aaaa/subagents/agent-b', [...old, prompt('03:00', 'B'), priced('04:00', 'b', 22)]);
  finish('b', [a, b], '4.0');
  write('aaaa/subagents/agent-a', [...old, prompt('05:00', 'Next'), priced('05:30', 'c', 5), priced('06:00', 'd', 6)]);
  finish('a', [{ ...a, tokens: 22, turns: 2, agentMinutes: 2 }, b], '5.0');
  const workers = (await board()).aaaa.agents;
  assert.deepEqual(workers.map(w => [w.id, w.tokens, w.turns, w.agentMinutes]), [['a', 22, 2, 2], ['b', 22, 1, 1]]);
});

for (const kind of ['tool', 'update', 'prompt', 'untimed']) for (const missing of [false, true]) {
  test(`a fork keeps its verified time after a paid reply (${kind}, missing count: ${missing})`, async t => {
    const { write, board, rows, dir } = fixture(t);
    const worker = [prompt('01:00', 'Worker'), priced('02:00', 'shared', 31)];
    if (kind === 'untimed') delete worker[1].timestamp;
    write('aaaa', parent);
    write('aaaa/subagents/agent-worker', kind === 'prompt' ? worker.slice(1) : worker);
    run();
    const source = write('bbbb', child);
    const fork = worker.slice();
    if (kind === 'update') fork[1] = priced('03:00', 'shared', 31);
    if (missing) delete fork[1].message.usage;
    if (kind !== 'update' && kind !== 'prompt') fork.push({ type: 'user', timestamp: at('03:00'), message: { content: [{ type: 'tool_result' }] } });
    write('bbbb/subagents/agent-worker', fork);
    run();
    const anotherTask = ['aaaa-2', rows()[0].started, 'shop', 'Next task', '', 2, '0.5', 50, 0, '', '', '', '', '', 'full', '', ''];
    fs.appendFileSync(path.join(dir, 'shop.csv'), anotherTask.join(',') + '\n');
    const projects = path.dirname(path.dirname(source));
    const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key: rows()[1].key, restore: true });
    for (const chat of [restored, (await board()).bbbb]) {
      const [w] = chat.agents;
      assert.deepEqual([w.turns, w.tokens, w.agentMinutes], [1, 0, kind === 'untimed' ? 2 : 1]);
    }
    write('bbbb/subagents/agent-worker', [worker[0], priced('03:30', 'shared', 42)]);
    const later = await require('../hooks/band/threads').indexThreads(dir, projects, { key: rows()[1].key, restore: true });
    const [saved] = later.agents;
    assert.deepEqual([saved.turns, saved.tokens, saved.agentMinutes], [1, 0, kind === 'untimed' ? 2 : 1]);
  });
}

test('a live extension and its earlier receipt cover the same worker reply only once', async t => {
  const { write, rows, csv, dir, board } = fixture(t);
  const transcript = write('aaaa', parent);
  const log = [prompt('01:00', 'Worker'), priced('02:00', 'shared', 31)];
  write('aaaa/subagents/agent-worker', log);
  run();
  const original = csv(), first = rows()[0];
  write('bbbb', child);
  write('bbbb/subagents/agent-worker', [...log,
    { type: 'user', timestamp: at('03:00'), message: { content: [{ type: 'tool_result' }] } }]);
  run();
  write('aaaa', [...parent, prompt('04:00', 'Resume'), priced('04:10', 'extra', 11)]);
  const row = [first.key, first.started, 'shop', 'Resume', first.cost_usd, 2, '1.3', +first.tokens_total + 11,
    first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
  require('node:child_process').execFileSync(process.execPath, [require.resolve('../hooks/band/ledger')], { input: JSON.stringify({
    file: path.join(dir, 'shop.csv'), header: CSV_HEADER, row, key: first.key, restoredKey: first.key, transcript,
  }) });
  assert.notEqual(rows()[0].import_usage, first.import_usage);
  assert.equal((await board()).bbbb.agents[0].tokens, 0);
  const uncovered = [log[0], priced('02:00', 'shared', 42)];
  write('bbbb/subagents/agent-worker', uncovered);
  for (const name of ['a.csv', 'z.csv']) {
    fs.writeFileSync(path.join(dir, name), original);
    const [w] = (await board()).bbbb.agents;
    assert.deepEqual([w.started, w.logUsage?.tokens, w.logUsage?.agentMinutes], [null, null, 1]);
    fs.unlinkSync(path.join(dir, name));
  }
  const update = priced('03:01', 'shared', 43);
  for (const project of ['shop', 'tree']) {
    write('bbbb/subagents/agent-worker', project === 'shop' ? [...uncovered, update] : uncovered);
    if (project === 'tree') write('bbbb/subagents/agent-worker', [log[0], update], project);
    const [w] = (await board()).bbbb.agents;
    assert.deepEqual([w.started, w.logUsage?.tokens, w.logUsage?.agentMinutes], [null, null, 1]);
  }
});

test('a completed zero-duration worker can later have a verified tool tail', t => {
  const { write, rows, dir } = fixture(t);
  const source = write('aaaa', parent);
  run();
  const first = rows()[0];
  const worker = [prompt('01:00', 'Worker'), priced('01:00', 'instant', 11)];
  write('aaaa/subagents/agent-worker', worker);
  const live = [first.key, first.started, 'shop', 'Resumed A', first.cost_usd, 1, first.agent_minutes,
    +first.tokens_total + 11, first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
  require('node:child_process').execFileSync(process.execPath, [require.resolve('../hooks/band/ledger')], { input: JSON.stringify({
    file: path.join(dir, 'shop.csv'), header: CSV_HEADER, row: live, key: first.key, legacyKey: first.key,
    restoredKey: first.key, transcript: source, agentId: 'worker', turnDurationMs: 0,
  }) });
  fs.unlinkSync(source);
  write('bbbb', child);
  write('bbbb/subagents/agent-worker', [...worker,
    { type: 'user', timestamp: at('02:00'), message: { content: [{ type: 'tool_result' }] } }]);
  run();
  assert.deepEqual(rows().map(r => r.agent_minutes), ['0.2', '1.2']);
});

test('a saved worker error retains its time without a prompt or a billed reply', async t => {
  const { write, board } = fixture(t);
  const failure = { type: 'assistant', uuid: 'local-error', timestamp: at('01:10'), message: { model: '<synthetic>' } };
  const replies = [priced('00:10', 'agent', 11), failure];
  write('aaaa', parent);
  const first = [prompt('00:00', 'Work'), replies[0]];
  write('aaaa/subagents/agent-worker', [...first, prompt('00:10', 'Continue'), failure]);
  write('aaaa/subagents/agent-other', [prompt('00:10', 'Check'), { ...failure, uuid: 'second' }]);
  run();
  write('aaaa/subagents/agent-worker', first);
  const other = write('aaaa/subagents/agent-worker', [failure], 'tree');
  const split = (await board()).aaaa.agents.find(w => w.id === 'worker');
  assert.deepEqual([split.tokens, split.agentMinutes * 60, split.turns], [11, 70, 1]);
  fs.unlinkSync(other);
  write('aaaa/subagents/agent-worker', replies);
  write('aaaa/subagents/agent-other', [{ ...failure, uuid: 'second' }]);
  const workers = (await board()).aaaa.agents;
  assert.deepEqual(workers.map(w => [w.id, w.tokens, w.agentMinutes * 60, w.turns]), [['other', 0, 60, 0], ['worker', 11, 70, 0]]);
});

test('a worker turn ending in an error keeps its time and contributes no billed reply', async t => {
  const { write, rows, board } = fixture(t);
  const scope = { uuid: 'worker-error-prompt', ...prompt('01:00', 'Try again') };
  const error = { type: 'assistant', timestamp: at('02:00'), message: { model: '<synthetic>', content: 'error' } };
  const worker = [prompt('00:00', 'Work'), priced('00:10', 'agent', 11), scope, error];
  const asMain = sessionStats(worker);
  const asAgent = sessionStats(parent, worker);
  assert.deepEqual([asMain.agentMs, asMain.turns, asMain.tokens], [70000, 2, 11]);
  assert.deepEqual([asAgent.agentMs, asAgent.turns, asAgent.tokens], [80000, 1, 2231]);
  const anonymous = [prompt('01:00', 'Try again'), error];
  assert.equal(sessionStats(parent, [anonymous, anonymous]).agentMs, 130000, 'independent anonymous agents can fail together');
  const source = write('aaaa', parent);
  write('aaaa/subagents/agent-worker', worker);
  run();
  fs.unlinkSync(source);
  write('bbbb', child);
  write('bbbb/subagents/agent-copy', worker);
  run();
  assert.deepEqual(rows().map(r => [r.agent_minutes, +r.turns, +r.tokens_total]), [['1.3', 1, 2231], ['0.2', 1, 1110]]);
  write('cccc', parent);
  write('cccc/subagents/agent-own', [{ ...scope, uuid: 'separate-failure' }, error]);
  run();
  assert.deepEqual(rows().slice(-1).map(r => [r.agent_minutes, +r.turns, +r.tokens_total]), [['1.0', 0, 0]]);
  const [detail] = (await board()).cccc.agents;
  assert.deepEqual([detail.turns, detail.agentMinutes, detail.tokens], [1, 1, 0]);
});

for (const [uuid, promptId] of [['local-error'], [], [undefined, 'main-prompt']])
  test(`a worker copy keeps just its own work after a main error (scope: ${uuid || promptId || 'reply'})`, async t => {
    const { write, rows, board, csv, dir } = fixture(t);
    const main = [{ ...prompt('00:00', 'Main'), uuid: promptId }, priced('00:10', 'shared', 11)];
    const error = { type: 'assistant', uuid, timestamp: at('01:10'), message: { id: '<synthetic>', model: '<synthetic>' } };
    const failed = [...main, error];
    const worker = [...failed, prompt('02:00', 'New work'), priced('02:10', 'worker', 11)];
    const copied = sessionStats(failed, worker);
    assert.deepEqual([copied.agentMs, copied.tokens, copied.turns], [80000, 22, 1]);
    const extended = [...main, { type: 'user', timestamp: at('01:10'), message: { content: [{ type: 'tool_result' }] } }];
    const tail = sessionStats(main, extended);
    assert.deepEqual([tail.agentMs, tail.tokens, tail.turns], [70000, 11, 1]);
    write('aaaa', failed);
    write('aaaa/subagents/agent-copy', worker);
    run();
    assert.deepEqual(rows().map(r => [r.agent_minutes, +r.tokens_total, +r.turns]), [['1.3', 22, 1]]);
    const [detail] = (await board()).aaaa.agents;
    assert.deepEqual([detail.turns, detail.agentMinutes * 60, detail.tokens], [1, 10, 11]);
    write('aaaa', failed.slice(1));
    const [partial] = (await board()).aaaa.agents;
    assert.deepEqual([partial.turns, partial.agentMinutes * 60, partial.tokens], [1, 10, 11]);
    // An older live SDK run has no import receipt or human prompt.
    fs.writeFileSync(path.join(dir, 'shop.csv'), csv().replace(rows()[0].import_usage, '').replace(',import,', ',full,'));
    write('aaaa', failed.map(r => ({ ...r, turnOrigin: 'sdk', origin: undefined })));
    const automated = (await board()).aaaa;
    const [copy] = automated.agents;
    assert.deepEqual([automated.kind, copy.turns, copy.agentMinutes * 60, copy.tokens], ['automated', 1, 10, 11]);
    write('aaaa', failed.slice(1));
    const [older] = (await board()).aaaa.agents;
    assert.deepEqual([older.turns, older.agentMinutes * 60, older.tokens], [1, 10, 11]);
  });

for (const failure of [false, true]) {
  test(`a copied main ${failure ? 'error' : 'reply'} still belongs to the chat after a lost second prompt`, async t => {
    const { write, board, csv, dir, rows } = fixture(t);
    const first = [prompt('00:00', 'Main'), priced('00:10', 'first', 11)];
    const last = failure ? { type: 'assistant', uuid: 'failure', timestamp: at('51:00'), message: { model: '<synthetic>' } }
      : priced('51:00', 'later', 11);
    const full = [...first, prompt('50:00', 'Continue'), last];
    const tool = { type: 'user', timestamp: at('52:00'), message: { content: [{ type: 'tool_result' }] } };
    write('aaaa', full);
    write('aaaa/subagents/agent-copy', [...full, tool]);
    run();
    const usage = async () => (await board()).aaaa.agents.map(w => [w.turns, w.agentMinutes, w.tokens]);
    const raw = csv(), file = path.join(dir, 'shop.csv');
    const legacy = raw.replace(rows()[0].import_usage, '').replace(',import,', ',full,');
    for (const data of [raw, legacy]) {
      fs.writeFileSync(file, data);
      write('aaaa', [...first, last]);
      assert.deepEqual(await usage(), [[1, 1, 0]]);
      write('aaaa', [...first, last, tool]);
      assert.deepEqual(await usage(), [[null, null, null]]);
    }
  });
}

test('a missing main prompt leaves only later tool work for a worker copy', async t => {
  const { write, board, csv, dir, rows } = fixture(t);
  const main = [prompt('00:00', 'Main'), priced('01:00', 'shared', 11)];
  const tool = { type: 'user', timestamp: at('02:00'), message: { content: [{ type: 'tool_result' }] } };
  write('aaaa', main);
  write('aaaa/subagents/agent-copy', main.slice(1));
  const other = priced('01:00', 'other', 11);
  write('bbbb', [main[0], other]);
  write('bbbb/subagents/agent-copy', [main[0], other, tool]);
  run();
  write('aaaa', main.slice(1));
  write('bbbb', [other]);
  const { aaaa, bbbb } = await board();
  assert.equal(aaaa.agents[0].agentMinutes, null);
  assert.deepEqual(bbbb.agents.map(w => [w.agentMinutes, w.tokens]), [[1, 0]]);
  const file = path.join(dir, 'shop.csv'), raw = csv();
  const legacy = rows().reduce((text, r) => text.replace(r.import_usage, '').replace(',import,', ',full,'), raw);
  fs.writeFileSync(file, legacy);
  write('aaaa/subagents/agent-copy', main);
  const older = await board();
  assert.equal(older.aaaa.agents[0].agentMinutes, null);
  assert.deepEqual(older.bbbb.agents.map(w => [w.agentMinutes, w.tokens]), [[1, 0]]);
  write('bbbb', [other, tool]);
  assert.equal((await board()).bbbb.agents[0].agentMinutes, null);
  fs.writeFileSync(file, raw);
  assert.equal((await board()).bbbb.agents[0].agentMinutes, null);
});

test('a later worker extends a main reply after the main transcript is removed', async t => {
  const { write, rows, board } = fixture(t);
  const original = [prompt('00:00', 'Main'), priced('00:10', 'shared', 11)];
  const file = write('aaaa', original);
  run();
  fs.unlinkSync(file);
  write('bbbb', original);
  write('bbbb/subagents/agent-copy', [...original,
    { type: 'user', timestamp: at('01:10'), message: { content: [{ type: 'tool_result' }] } }]);
  run();
  assert.deepEqual(rows().map(r => [r.agent_minutes, +r.tokens_total, +r.turns]), [['0.2', 11, 1], ['1.0', 0, 0]]);
  const [detail] = (await board()).bbbb.agents;
  assert.deepEqual([detail.turns, detail.agentMinutes, detail.tokens], [1, 1, 0]);
});

test('parent and fork keep three replies, two turns and their own work', t => {
  const { write, rows, csv } = fixture(t);
  write('aaaa-parent', parent);
  write('bbbb-child', child);
  assert.deepEqual(run(), { sessions: 2, added: 2 });
  const [a, b] = rows();
  assert.deepEqual([a.name, b.name], ['Parent', 'Child']);
  assert.deepEqual([+a.tokens_total, +b.tokens_total], [2220, 1110]);
  assert.equal(+a.tokens_total + +b.tokens_total, 3330);
  assert.deepEqual([+a.turns, +b.turns], [1, 1]);
  assert.deepEqual([a.agent_minutes, b.agent_minutes], ['0.2', '0.2']);
  assert.equal(b.key, `bbbb-child-${Date.parse(at('01:10'))}`);
  const original = csv();
  assert.deepEqual(run(), { sessions: 2, added: 0 });
  assert.equal(csv(), original);

  write('0000-new-fork', [...parent, prompt('02:00', 'New fork'), reply('02:10', 'c1')]);
  assert.deepEqual(run(), { sessions: 3, added: 1 });
  assert.ok(csv().startsWith(original));
  assert.equal(+rows()[2].tokens_total, 1110, 'a new fork cannot reclaim the recorded parent replies');
});

test('out-of-order copies keep the new tool time, task name and verified fork cost', t => {
  const { write, rows } = fixture(t);
  write('zzzz-parent', parent);
  const slash = prompt('01:00', '/help');
  const first = reply('01:10', 'child-help', 110, 'unpriced-model');
  const tool = { type: 'user', timestamp: at('01:40'), message: { content: [{ type: 'tool_result', tool_use_id: 'tool1' }] } };
  write('aaaa-child', [slash, first, parent[1], tool, prompt('02:00', 'Fix checkout'),
    reply('02:10', 'child-fix', 110, 'unpriced-model'), parent[2],
    { type: 'cost-state', sessionId: 'aaaa-child', totalCostUSD: 1.50 },
    { type: 'cost-state', sessionId: 'zzzz-parent', totalCostUSD: 9 }]);
  write('zzzz-parent/subagents/agent-copy', [reply('00:11', 'shared-agent', 1)]);
  write('aaaa-child/subagents/agent-copy', [reply('00:11', 'shared-agent')]);
  assert.deepEqual(run(), { sessions: 2, added: 2 });
  const [a, b] = rows();
  assert.deepEqual([+a.tokens_total, +b.tokens_total], [3330, 2220], 'the earlier session gets the best subagent snapshot');
  assert.equal(b.key, `aaaa-child-${Date.parse(at('01:10'))}`);
  assert.equal(b.turns, '2');
  assert.equal(b.agent_minutes, '0.8', '40 seconds for the first turn and 10 for the second');
  assert.equal(b.name, 'Fix checkout');
  assert.equal(b.cost_usd, '1.50');
});

test('a copied reply cannot make a fork cost stale, but new owned work does', t => {
  const { write, rows } = fixture(t);
  write('aaaa-parent', parent);
  for (const [id, tail, costId] of [
    ['bbbb-final', [parent[1]], 'bbbb-final'],
    ['cccc-stale', [reply('02:00', 'later', 110, 'unpriced-model'), parent[1]], 'cccc-stale'],
    ['dddd-wrong', [parent[1]], 'aaaa-parent'],
  ]) {
    write(id, [...parent, prompt('01:00', id), reply('01:10', id, 110, 'unpriced-model'),
      { type: 'cost-state', sessionId: costId, totalCostUSD: 1.50 }, ...tail]);
  }
  run();
  assert.deepEqual(rows().slice(1).map(r => [r.name, r.cost_usd]).sort(([a], [b]) => a.localeCompare(b)), [
    ['bbbb-final', '1.50'], ['cccc-stale', ''], ['dddd-wrong', ''],
  ]);
});

test('a subagent-only fork uses its own model and only a cost covering its last work', async t => {
  const { write, rows, board } = fixture(t);
  write('aaaa-parent', parent);
  for (const [id, costTime] of [['bbbb-final', '00:30'], ['cccc-stale', '00:20']]) {
    write(id, [...parent, { type: 'cost-state', timestamp: at(costTime), sessionId: id, totalCostUSD: 1.50 }]);
    write(id + '/subagents/agent-own', [reply('00:15', id, 100, 'unpriced-model'), reply('00:25', id, 110, 'unpriced-model')]);
  }
  run();
  assert.deepEqual(rows().slice(1).map(r => [r.cost_usd, r.model, +r.tokens_total, +r.turns]), [
    ['1.50', 'unpriced-model', 1110, 0], ['', 'unpriced-model', 1110, 0],
  ]);
  const [detail] = (await board())['bbbb-final'].agents;
  assert.deepEqual([detail.tokens, detail.agentMinutes, detail.turns], [1110, 0, 0]);
});

for (const [original, copy] of [['a', 'b'], ['z', 'a']]) {
  test(`a parent keeps the shared turn when both workers continue (${original} to ${copy})`, async t => {
    const { write, board, rows, dir } = fixture(t);
    const source = write('aaaa', parent);
    const prefix = [prompt('01:00', 'First'), priced('02:00', 'shared', 31)];
    write('aaaa/subagents/agent-' + original, [...prefix, prompt('03:00', 'Parent'), priced('04:00', 'p', 44)]);
    const log = write('aaaa/subagents/agent-' + copy, [...prefix, prompt('05:00', 'Child'), priced('06:00', 'c', 25)]);
    fs.writeFileSync(log.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ parentAgentId: original }));
    run();
    const workers = (await board()).aaaa.agents;
    assert.deepEqual([original, copy].map(id => {
      const w = workers.find(a => a.id === id);
      return [w.tokens, w.turns, w.agentMinutes];
    }), [[75, 2, 2], [25, 1, 1]]);
    // The parent's first reply still identifies it even when only the child has the prompt.
    write('aaaa/subagents/agent-' + original, [prefix[1], prompt('03:00', 'Parent'), priced('04:00', 'p', 44)]);
    const projects = path.dirname(path.dirname(source));
    const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key: rows()[0].key, restore: true });
    for (const snapshot of [(await board()).aaaa, restored]) {
      assert.deepEqual([original, copy].map(id => {
        const w = snapshot.agents.find(a => a.id === id);
        return [w.tokens, w.agentMinutes];
      }), [[75, 2], [25, 1]]);
    }
  });

  test(`a worker that copies another worker only shows its own later work (${original} to ${copy})`, async t => {
    const { write, rows, board, csv, dir } = fixture(t);
    write('aaaa', [prompt('00:00', 'Main'), priced('00:10', 'main', 11)]);
    const first = [prompt('01:00', 'Worker'), priced('02:00', 'worker', 11)];
    const source = write('aaaa/subagents/agent-' + original, first);
    write('aaaa/subagents/agent-' + copy, [...first, prompt('03:00', 'More'), priced('04:00', 'more', 11)]);
    run();
    assert.equal(+rows()[0].tokens_total, 33);
    assert.deepEqual((await board()).aaaa.agents.map(w => [w.tokens, w.agentMinutes, w.turns]), [[11, 1, 1], [11, 1, 1]]);
    const file = path.join(dir, 'shop.csv');
    const raw = csv();
    fs.writeFileSync(file, raw.replace(rows()[0].import_usage, '').replace(',import,', ',full,'));
    assert.deepEqual((await board()).aaaa.agents.map(w => w.tokens), [11, 11]);
    fs.writeFileSync(file, raw);
    fs.unlinkSync(source);
    const workers = (await board()).aaaa.agents;
    assert.equal(workers.find(w => w.id === original).tokens, null);
    assert.equal(workers.find(w => w.id === copy).tokens, 22);
  });
}

const toolResult = { type: 'user', timestamp: at('02:00'), message: { content: [{ type: 'tool_result' }] } };
for (const missing of ['child', 'copy']) test('a shared wait missing from the ' + missing + ' counts once', async t => {
  const { write, rows, workerSnapshots } = fixture(t);
  const prefix = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)];
  const tool = { ...toolResult, timestamp: at('01:30') }, next = priced('01:35', 'next', 11);
  const owner = [...prefix, tool, priced('01:40', 'own', 7)];
  const child = [...prefix, next];
  const copy = [...prefix, next, { ...toolResult, timestamp: at('01:45') }];
  (missing === 'child' ? copy : child).splice(2, 0, tool);
  for (const order of [[owner, copy, child], [owner, child, copy], [copy, child, owner],
    [copy, owner, child], [child, copy, owner], [child, owner, copy]]) {
    assert.equal(sessionStats(parent, order).agentMs, 65000);
  }
  write('aaaa', parent);
  write('aaaa/subagents/agent-a', owner);
  for (const [name, records, parentAgentId] of [['b', copy, 'c'], ['c', child, 'a']]) {
    const file = write('aaaa/subagents/agent-' + name, records);
    fs.writeFileSync(file.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId }));
  }
  run();
  assert.equal(rows()[0].agent_minutes, '1.1');
  for (const chat of await workerSnapshots()) {
    assert.deepEqual(chat.agents.map(w => [w.id, (w.logUsage || w).agentMinutes * 60]).sort(),
      [['a', 40], ['b', 10], ['c', 5]]);
  }
});

for (const [action, own, other, expected] of [
  ['parent tool wait', [toolResult], [priced('01:50', 'child', 11)], [[31, 60], [11, 30]]],
  ['child tool wait', [priced('01:50', 'own', 7)], [toolResult, priced('02:10', 'child', 11)], [[38, 50], [11, 50]]],
  ['copied parent IDs', [], [toolResult, priced('02:10', 'child', 11)], [[31, 20], [11, 50]]],
  ['copied IDs without metadata', [priced('01:50', 'own', 7)], [toolResult, priced('02:10', 'child', 11)], [[38, 50], [11, 50]]],
  ['lost child prompt', [priced('01:50', 'own', 7)], [toolResult, priced('02:10', 'child', 11)], [[38, 50], [11, 50]]],
  ['undated shared reply', [priced('01:50', 'own', 7)], [toolResult, priced('02:10', 'child', 11)], [[38, 50], [11, 70]]],
  ['lost child prompt and undated reply', [priced('01:50', 'own', 7)], [toolResult, priced('02:10', 'child', 11)], [[38, 50], [11, 70]]],
  ['undated parent update', [priced('01:50', 'shared', 41), priced('02:00', 'own', 7)],
    [priced('02:10', 'child', 11), { ...toolResult, timestamp: at('02:20') }], [[48, 60], [11, 30]]],
  ['undated child update', [], [priced('01:50', 'shared', 41), priced('02:10', 'child', 11)], [[41, 50], [11, 20]]],
  ...[['31:59', 1859], ['32:00', 1860], ['32:01', 60]].flatMap(([time, seconds]) => [
    ['undated reply before child update at ' + time, [toolResult], [priced(time, 'shared', 42)], [[42, seconds]]],
    ['undated reply before parent update at ' + time, [priced(time, 'shared', 42)], [toolResult], [[42, seconds]]],
  ]),
  ['lost child prompt during parent wait', [toolResult], [priced('01:50', 'child', 11)], [[31, 60], [11, 30]]],
  ['lost child prompt before update', [priced('31:21', 'shared', 41)], [toolResult], [[41, 1821]]],
  ['tool before update', [{ ...toolResult, timestamp: at('16:20') }],
    [priced('31:25', 'shared', 41), priced('31:35', 'child', 11)], [[41, 1825], [11, 10]]],
  ...[25, 49, 50, 51].map(second => ['tool after update at 31:' + second, [priced('01:50', 'shared', 41)],
    [{ ...toolResult, timestamp: at('31:' + second) }, priced('31:' + (second + 5), 'child', 11)],
    [[41, 50], [11, second > 50 ? 5 : 1755 + second]]]),
  ['copied tool wait', [toolResult], [toolResult, priced('02:10', 'child', 11)], [[31, 60], [11, 10]]],
  ['reply update', [priced('02:10', 'own', 7)], [priced('01:50', 'shared', 40), priced('02:00', 'child', 11)], [[47, 70], [11, 10]]],
  ['parent update', [priced('01:40', 'shared', 40), priced('02:10', 'own', 7)], [priced('01:50', 'child', 11), toolResult], [[47, 70], [11, 20]]],
  ['missing prompt', [priced('01:50', 'shared', 40)], [priced('02:20', 'child', 11)], [[40, 50], [11, 30]]],
  ['missing tool prompt', [toolResult], [toolResult], [[31, 60]]],
  ['missing parent prompt', [toolResult], [priced('01:50', 'child', 11)], [[31, 60], [11, 30]]],
  ['tool after idle', [{ ...toolResult, timestamp: at('31:21') }, { ...toolResult, timestamp: at('31:31') }, priced('31:41', 'own', 7)],
    [toolResult, priced('02:10', 'child', 11)], [[38, 40], [11, 50]]],
  ...[19, 20, 21].map(second => {
    const wait = second === 21 ? 0 : 1780 + second;
    return ['wait ending at 31:' + second, [{ ...toolResult, timestamp: at('31:' + second) }, priced('31:' + (second + 10), 'own', 7)],
      [toolResult, priced('02:10', 'child', 11)], [[38, 30 + wait], [11, wait ? 10 : 50]]];
  }),
  ['sibling update', [priced('01:30', 'own', 7)], [priced('01:40', 'child', 11)], [[47, 30], [11, 20]]],
  ['shared follow-up', [priced('02:10', 'both', 7)], [toolResult, priced('02:10', 'both', 7), prompt('02:20', 'Next'), priced('02:50', 'child', 11)], [[38, 70], [11, 30]]],
]) {
  for (const id of ['a', 'z']) test(`shared reply time matches on import and resume for ${action} (parent ${id})`, async t => {
    const { write, rows, workerSnapshots } = fixture(t);
    write('aaaa', parent);
    const shared = [prompt('01:00', 'Work'), priced(action === 'sibling update' ? '01:10' : '01:20', 'shared', 31)];
    if (action.includes('undated')) delete shared[1].timestamp;
    const owner = [...shared, ...own], child = [...shared, ...other];
    if (action.includes('IDs')) {
      for (const r of shared) r.agentId = id;
      for (let i = shared.length; i < child.length; i++) child[i] = { ...child[i], agentId: 'child' };
    }
    const siblingLog = action === 'sibling update' && [...shared, priced('01:20', 'shared', 40)];
    const total = expected.reduce((sum, [, seconds]) => sum + seconds, 10);
    const missing = action.startsWith('missing') ? id : action.startsWith('lost child') ? 'child' : undefined;
    const copies = [child];
    if (action === 'reply update') copies.push([shared[0], ...other]);
    if (action === 'parent update') {
      const partial = [prompt('01:35', 'Work'), own[0]];
      assert.equal(sessionStats(parent, [child, partial]).agentMs, 70000);
    }
    if (action === 'copied tool wait') {
      const last = priced('02:20', 'last', 11);
      assert.equal(sessionStats(parent, [[...shared, toolResult, last], [...shared, last]]).agentMs, 90000);
    }
    for (const log of copies) for (const order of [[owner, log], [log, owner]]) {
      assert.equal(sessionStats(parent, siblingLog ? [...order, siblingLog] : order).agentMs, total * 1000);
    }
    write('aaaa/subagents/agent-' + id, owner);
    const copy = write('aaaa/subagents/agent-child', child);
    if (!action.endsWith('without metadata')) fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: id }));
    if (siblingLog) {
      const sibling = write('aaaa/subagents/agent-sibling', siblingLog);
      fs.writeFileSync(sibling.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: id }));
    }
    run();
    const [row] = rows();
    assert.equal(row.agent_minutes, (total / 60).toFixed(1));
    if (action.endsWith('without metadata')) {
      write('aaaa/subagents/agent-child', [...child, { ...priced('02:40', 'unrelated', 123), agentId: id }]);
    }
    if (missing) write('aaaa/subagents/agent-' + missing, (missing === id ? owner : child).slice(1));
    for (const chat of await workerSnapshots()) {
      const active = chat.agents.filter(w => w.started || w.logUsage);
      assert.deepEqual(active.map(w => w.id).sort(), [id, 'child'].slice(0, expected.length).sort());
      for (const w of active) {
        const stats = w.logUsage || w;
        assert.deepEqual([stats.tokens, Math.round(stats.agentMinutes * 60000) / 1000], expected[w.id === id ? 0 : 1]);
        assert.equal(stats.turns, w.id === missing ? 0 : 1);
      }
    }
  });
}

for (const error of [false, true, 'anonymous']) test('copying a tagged worker keeps tool and error time with its owner, error ' + error, async t => {
  const { write, rows, board, dir } = fixture(t);
  const source = write('aaaa', parent);
  const first = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)].map(r => ({ ...r, agentId: 'owner' }));
  if (error) first.push({ type: 'assistant', uuid: error === true ? 'local-error' : undefined,
    timestamp: at('02:00'), agentId: 'owner', message: { model: '<synthetic>' } });
  write('aaaa/subagents/agent-owner', first);
  const second = [...first];
  if (!error) second.push({ ...toolResult, agentId: 'middle' });
  second.push({ ...priced('02:10', 'own', 11), agentId: 'middle' });
  const middle = write('aaaa/subagents/agent-middle', second);
  fs.writeFileSync(middle.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  run();
  const [row] = rows();
  const original = (await board()).aaaa;
  const copy = write('aaaa/subagents/agent-child', second);
  fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'middle' }));
  const projects = path.dirname(path.dirname(source));
  const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key: row.key, restore: true });
  const current = (await board()).aaaa;
  fs.unlinkSync(path.join(dir, 'import-usage', row.import_usage.slice(3) + '.json'));
  for (const chat of [original, restored, current, (await board()).aaaa]) {
    const active = chat.agents.filter(w => w.started || w.logUsage);
    assert.deepEqual(active.map(w => [w.id, (w.logUsage || w).agentMinutes * 60]).sort(),
      [['middle', error ? 10 : 50], ['owner', error ? 60 : 20]]);
  }
});

for (const mode of ['copied error', 'parent error', 'untagged error', 'shared update', 'own wait']) test('a missing prompt preserves time for ' + mode, async t => {
  const { write, workerSnapshots } = fixture(t);
  write('aaaa', parent);
  const prefix = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)].map(r => ({ ...r, agentId: 'owner' }));
  const owner = [...prefix], middle = [...prefix];
  if (mode.endsWith('error')) {
    const error = { type: 'assistant', uuid: 'local-error', timestamp: at('02:00'), agentId: 'owner', message: { model: '<synthetic>' } };
    owner.push(error);
    middle.push(error);
    if (mode === 'untagged error') for (const r of owner) delete r.agentId;
    else middle.push({ ...priced('02:10', 'own', 11), agentId: 'middle' });
  } else if (mode === 'shared update') {
    middle.push({ ...toolResult, agentId: 'middle' });
    write('aaaa/subagents/agent-middle', [...prefix, { ...priced('02:30', 'shared', 42), agentId: 'owner' }], 'tree');
    write('aaaa', parent, 'tree');
  } else {
    owner.push({ ...toolResult, agentId: 'owner' });
    middle.push(...[priced('01:40', 'own', 11), { ...toolResult, timestamp: at('02:10') }, priced('02:20', 'next', 7)]
      .map(r => ({ ...r, agentId: 'middle' })));
    const child = write('aaaa/subagents/agent-child', [...middle, { ...priced('03:00', 'last', 9), agentId: 'child' }]);
    fs.writeFileSync(child.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'middle' }));
  }
  write('aaaa/subagents/agent-owner', owner);
  const copy = write('aaaa/subagents/agent-middle', middle);
  fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  run();
  if (mode === 'shared update' || mode === 'parent error') write('aaaa/subagents/agent-owner', owner.slice(1));
  else write('aaaa/subagents/agent-middle', middle.slice(1));
  for (const chat of await workerSnapshots()) {
    const active = chat.agents.filter(w => w.started || w.logUsage);
    assert.deepEqual(active.map(w => [w.id, (w.logUsage || w).agentMinutes * 60]).sort(),
      mode === 'shared update' ? [['owner', 90]] : mode === 'untagged error' ? [['owner', 60]]
        : mode.endsWith('error') ? [['middle', 10], ['owner', 60]] : [['child', 40], ['middle', 60], ['owner', 60]]);
    if (mode === 'parent error') {
      const owner = active.find(w => w.id === 'owner');
      assert.equal((owner.logUsage || owner).turns, 0);
    }
  }
});

for (const error of [true, false]) test('a tagged copy preserves a partial parent turn, error ' + error, async t => {
  const { write, workerSnapshots } = fixture(t);
  write('aaaa', parent);
  const prefix = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31),
    error ? { type: 'assistant', uuid: 'local-error', timestamp: at('01:45'), message: { model: '<synthetic>' } }
      : priced('01:45', 'second', 13)].map(r => ({ ...r, agentId: 'owner' }));
  const child = [...prefix];
  if (error) child.push({ ...toolResult, agentId: 'child' });
  child.push({ ...priced('02:05', 'own', 11), agentId: 'child' });
  write('aaaa/subagents/agent-owner', prefix);
  const copy = write('aaaa/subagents/agent-child', child);
  fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  run();
  if (error) write('aaaa/subagents/agent-child', child.slice(1));
  else write('aaaa/subagents/agent-owner', prefix.slice(0, 2));
  for (const chat of await workerSnapshots()) {
    assert.deepEqual(chat.agents.map(w => {
      const u = w.logUsage || w;
      return [w.id, u.tokens, u.agentMinutes * 60, u.turns];
    }).sort(), [['child', 11, 20, error ? 0 : 1], ['owner', error ? 31 : 44, 45, 1]]);
  }
});

for (const missing of ['owner', 'child']) test('an undated shared reply survives a missing prompt on ' + missing, async t => {
  const { write, workerSnapshots } = fixture(t);
  write('aaaa', parent);
  const shared = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)].map(r => ({ ...r, agentId: 'owner' }));
  delete shared[1].timestamp;
  const owner = [...shared], child = [...shared, { ...priced('01:45', 'own', 11), agentId: 'child' }];
  if (missing === 'child') owner.push({ ...priced('01:20', 'shared', 42), agentId: 'owner' });
  write('aaaa/subagents/agent-owner', owner);
  const copy = write('aaaa/subagents/agent-child', child);
  fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  run();
  write('aaaa/subagents/agent-' + missing, (missing === 'owner' ? owner : child).slice(1));
  for (const chat of await workerSnapshots()) {
    assert.deepEqual(chat.agents.map(w => {
      const u = w.logUsage || w;
      return [w.id, u.tokens, u.agentMinutes * 60, u.turns];
    }).sort(), missing === 'owner' ? [['child', 11, 45, 1], ['owner', 31, 0, 0]] : [['child', 11, 25, 0], ['owner', 42, 20, 1]]);
  }
});

for (const [missing, tagged, error] of [
  ['tool result', true], ['tool result', false], ['file', true], ['file', true, true],
]) test(`a copied wait survives losing the parent ${missing}, tagged ${tagged}, error ${!!error}`, async t => {
  const { write, rows, board, dir } = fixture(t);
  const source = write('aaaa', parent);
  const prefix = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)];
  if (tagged) for (const r of prefix) r.agentId = 'owner';
  if (error) prefix.push({ type: 'assistant', uuid: 'local-error', timestamp: at('01:40'), agentId: 'owner', message: { model: '<synthetic>' } });
  const wait = { ...toolResult, agentId: missing === 'file' ? 'child' : 'owner' };
  const owner = write('aaaa/subagents/agent-owner', missing === 'file' ? prefix : [...prefix, wait]);
  const copy = write('aaaa/subagents/agent-child', [...prefix, wait, { ...priced('02:10', 'own', 11), agentId: 'child' }]);
  fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  run();
  if (missing === 'file') fs.unlinkSync(owner);
  else write('aaaa/subagents/agent-owner', prefix);
  const [row] = rows();
  const projects = path.dirname(path.dirname(source));
  const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key: row.key, restore: true });
  const indexed = (await board()).aaaa;
  fs.unlinkSync(path.join(dir, 'import-usage', row.import_usage.slice(3) + '.json'));
  for (const chat of [restored, indexed, (await board()).aaaa]) {
    const active = chat.agents.filter(w => w.started || w.logUsage).map(w => {
      const u = w.logUsage || w;
      return [w.id, u.tokens, u.agentMinutes * 60, u.turns];
    });
    assert.deepEqual(active.sort(), missing === 'file' ? [['child', 11, error ? 30 : 50, 1]] : [['child', 11, 10, 1], ['owner', 31, 60, 1]]);
  }
});

for (const [name, tail, receipt] of [
  ['a saved tool interval stays with the child', [toolResult, priced('02:10', 'own', 11)], true],
  ['a shared update stays with the parent without a receipt', [priced('01:35', 'shared', 42)], false],
]) test(name + ' after both prompts disappear', async t => {
  const { write, rows, board, dir } = fixture(t);
  const source = write('aaaa', parent);
  const owner = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)];
  const child = [...owner, ...tail];
  write('aaaa/subagents/agent-owner', owner);
  const copy = write('aaaa/subagents/agent-child', child);
  fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  run();
  write('aaaa/subagents/agent-owner', owner.slice(1));
  write('aaaa/subagents/agent-child', child.slice(1));
  const [row] = rows();
  if (!receipt) fs.unlinkSync(path.join(dir, 'import-usage', row.import_usage.slice(3) + '.json'));
  const projects = path.dirname(path.dirname(source));
  const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key: row.key, restore: true });
  for (const chat of [restored, (await board()).aaaa]) {
    if (receipt) {
      assert.deepEqual(chat.agents.map(w => [w.id, w.agentMinutes * 60, w.turns]).sort(), [['child', 50, 0], ['owner', 20, 0]]);
      continue;
    }
    assert.ok(chat.agents.every(w => !w.started));
    assert.deepEqual(chat.agents.filter(w => w.logUsage).map(({ id, logUsage: u }) =>
      [id, u.tokens, u.agentMinutes * 60, u.turns]), [['owner', 42, 15, 0]]);
  }
});

for (const tagged of [false, true, 'unlinked']) test('a copied wait stays with the middle worker, tagged ' + tagged, async t => {
  const { write, rows, board, dir } = fixture(t);
  const source = write('aaaa', parent);
  const shared = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)];
  const last = { ...toolResult, timestamp: at('16:40') };
  if (tagged) {
    for (const r of shared) r.agentId = 'owner';
    last.agentId = 'middle';
  }
  const owner = write('aaaa/subagents/agent-owner', shared);
  const middle = write('aaaa/subagents/agent-middle', [...shared, { ...toolResult, timestamp: at('01:40') }, last]);
  const extra = tagged === 'unlinked' ? [] : [{ ...toolResult, timestamp: at('17:00'), agentId: 'child' }];
  const child = write('aaaa/subagents/agent-child', [...shared, last, ...extra, priced('17:10', 'own', 11)]);
  fs.writeFileSync(middle.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  if (tagged !== 'unlinked') fs.writeFileSync(child.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'middle' }));
  run();
  const [row] = rows();
  const projects = path.dirname(path.dirname(source));
  const restore = () => require('../hooks/band/threads').indexThreads(dir, projects, { key: row.key, restore: true });
  const snapshots = [await restore(), (await board()).aaaa];
  if (tagged === true) {
    fs.unlinkSync(owner);
    snapshots.push(await restore());
  }
  fs.unlinkSync(path.join(dir, 'import-usage', row.import_usage.slice(3) + '.json'));
  for (const [i, chat] of [...snapshots, (await board()).aaaa].entries()) {
    const active = chat.agents.filter(w => w.started || w.logUsage);
    assert.deepEqual(active.map(w => [w.id, (w.logUsage || w).agentMinutes * 60]).sort(),
      [['child', 30], ['middle', 920], ['owner', 20]].slice(0, tagged === true && i >= 2 ? 2 : 3));
    const child = chat.agents.find(w => w.id === 'child');
    assert.equal((child.logUsage || child).turns, 1);
  }
});

test('a later reply preserves an older save starting with a tool wait and no prompt', async t => {
  const { write, rows, board, dir, csv } = fixture(t);
  const source = write('aaaa', parent);
  const log = [priced('01:10', 'first', 11), { ...toolResult, timestamp: at('01:40') }];
  write('aaaa/subagents/agent-worker', [prompt('01:10', 'Work'), ...log]);
  run();
  const [row] = rows();
  fs.writeFileSync(path.join(dir, 'shop.csv'), csv().replace(row.import_usage, '').replace(',import,', ',full,'));
  const projects = path.dirname(path.dirname(source));
  for (const tail of [[], [priced('01:50', 'later', 15)]]) {
    write('aaaa/subagents/agent-worker', [...log, ...tail]);
    const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key: row.key, restore: true });
    for (const chat of [restored, (await board()).aaaa]) {
      const [w] = chat.agents;
      assert.deepEqual([w.tokens, w.agentMinutes * 60, w.turns], [11, 30, 0]);
    }
  }
});

test('one unreadable worktree copy leaves the readable worker available', async t => {
  const { write, rows, board, dir } = fixture(t);
  const source = write('aaaa', parent);
  write('aaaa', parent, 'tree');
  const worker = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)];
  const unreadable = write('aaaa/subagents/agent-worker', worker);
  write('aaaa/subagents/agent-worker', worker, 'tree');
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === unreadable) throw new Error('unreadable copy');
    return open(file, ...args);
  });
  run();
  const [row] = rows();
  const projects = path.dirname(path.dirname(source));
  const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key: row.key, restore: true });
  const indexed = (await board()).aaaa;
  fs.unlinkSync(path.join(dir, 'import-usage', row.import_usage.slice(3) + '.json'));
  for (const chat of [restored, indexed, (await board()).aaaa]) {
    const [w] = chat.agents, u = w.logUsage || w;
    assert.deepEqual([u.tokens, u.agentMinutes * 60, u.turns], [31, 20, 1]);
  }
});

test('a reply without a prompt keeps its verified time and date without inventing a turn', async t => {
  const { write, rows, board } = fixture(t);
  const first = priced('02:00', 'first', 11);
  write('aaaa', [prompt('01:00', 'Main'), priced('01:10', 'main', 11)]);
  write('aaaa/subagents/agent-worker', [prompt('01:00', 'Worker'), first]);
  run();
  write('aaaa/subagents/agent-worker', [first]);
  const [detail] = (await board()).aaaa.agents;
  assert.deepEqual([detail.tokens, detail.agentMinutes, detail.turns, detail.started], [11, 1, 0, rows()[0].started]);
});

test('a worker starting with a reply keeps its first date across a later turn', async t => {
  const { write, rows, board } = fixture(t);
  const later = [prompt('01:00', 'More'), priced('02:00', 'second', 22)].map(r =>
    ({ ...r, timestamp: r.timestamp.replace('10-01', '10-02') }));
  write('aaaa', parent);
  write('aaaa/subagents/agent-worker', [priced('00:00', 'first', 11), ...later]);
  run();
  const [detail] = (await board()).aaaa.agents;
  assert.deepEqual([detail.tokens, detail.agentMinutes, detail.turns, detail.started], [33, 1, 1, rows()[0].started]);
});

test('verified worker time keeps the checkpoints that only survive in another fork', async t => {
  const { write, rows, board } = fixture(t);
  const worker = [prompt('01:00', 'Work'), priced('02:00', 'shared', 31)];
  write('aaaa', parent);
  write('aaaa/subagents/agent-original', worker);
  write('bbbb', child);
  write('bbbb/subagents/agent-copy', [...worker, ...['21:00', '41:00'].map(time =>
    ({ type: 'user', timestamp: at(time), message: { content: [{ type: 'tool_result' }] } }))]);
  run();
  assert.equal(rows()[0].agent_minutes, '40.2');
  assert.equal((await board()).aaaa.agents[0].agentMinutes, 40);
});

for (const [parentId, forkId] of [['aaaa', 'zzzz'], ['zzzz', 'aaaa']]) {
  test(`verified parent and fork bills survive ID order ${parentId}/${forkId}`, t => {
    const { write, rows } = fixture(t);
    const history = [prompt('00:00', 'Parent'), reply('00:05', 'a1', 110, 'unpriced'), reply('00:10', 'a2', 110, 'unpriced')];
    write(parentId, [...history, { type: 'cost-state', sessionId: parentId, totalCostUSD: 1.50 }]);
    write(forkId, [...history, prompt('01:00', 'Fork'), reply('01:10', 'b1', 110, 'unpriced'),
      { type: 'cost-state', sessionId: forkId, totalCostUSD: 2.50 }]);
    run();
    assert.deepEqual(rows().map(r => [r.name, +r.tokens_total, +r.turns, r.cost_usd]), [
      ['Parent', 2220, 1, '1.50'], ['Fork', 1110, 1, '2.50'],
    ]);
  });
}

for (const [parentCost, expectedChild] of [[4.10, '0.10'], [1.08, '3.04']]) {
  test(`shared price uses only the uncovered part of a continued parent's ${parentCost} charge`, t => {
    const { write, rows } = fixture(t);
    const shared = [prompt('00:00', 'Shared'), priced('00:05', 'shared', 1000000)];
    write('aaaa-fork', [...shared, prompt('01:00', 'Child'), priced('01:10', 'child', 10000),
      { type: 'cost-state', sessionId: 'aaaa-fork', totalCostUSD: 0.10 }]);
    write('zzzz-parent', [...shared, prompt('02:00', 'Continued parent'), priced('02:10', 'p1', 10000),
      priced('02:20', 'p2', 10000), { type: 'cost-state', sessionId: 'zzzz-parent', totalCostUSD: parentCost }]);
    run();
    assert.deepEqual(rows().map(r => [+r.tokens_total, r.cost_usd]), [[1010000, expectedChild], [20000, parentCost.toFixed(2)]]);
  });
}

for (const [both, one] of [['aaaa', 'zzzz'], ['zzzz', 'aaaa']]) {
  test(`shared prices fit overlapping process charges in either fork ID order ${both}/${one}`, t => {
    const { write, rows } = fixture(t);
    const [a, b] = [priced('00:05', 'a', 250000), priced('00:10', 'b', 250000)];
    write('parent', [prompt('00:00', 'Parent'), a, b]);
    write(both, [prompt('01:00', 'Both'), a, b, priced('01:10', 'extra-both', 10000),
      { type: 'cost-state', sessionId: both, totalCostUSD: 1.04 }]);
    write(one, [prompt('01:00', 'One'), a, priced('01:10', 'extra-one-1', 10000), priced('01:20', 'extra-one-2', 10000),
      { type: 'cost-state', sessionId: one, totalCostUSD: 1.08 }]);
    run();
    assert.deepEqual(Object.fromEntries(rows().map(r => [r.name, r.cost_usd])), { Parent: '0.00', Both: '1.04', One: '1.08' });
  });
}

for (const [middle, last] of [['bbbb', 'cccc'], ['cccc', 'bbbb']]) {
  test(`charges follow both shared replies through a chain in ID order ${middle}/${last}`, t => {
    const { write, rows } = fixture(t);
    const x = priced('00:05', 'x', 250000);
    const y = priced('00:06', 'y', 250000);
    write('aaaa', [prompt('00:00', 'A'), x]);
    write(middle, [prompt('00:00', 'B'), x, y, { type: 'cost-state', sessionId: middle, totalCostUSD: 1 }]);
    write(last, [prompt('00:00', 'C'), y, priced('00:07', 'z', 10000), { type: 'cost-state', sessionId: last, totalCostUSD: 1.04 }]);
    run();
    assert.equal(rows().reduce((sum, r) => sum + Number(r.tokens_total), 0), 510000);
    assert.deepEqual(Object.fromEntries(rows().map(r => [r.name, r.cost_usd])), { A: '0.00', B: '1.00', C: '1.04' });
  });
}

test('a distinct process charge survives even when every reply was copied', t => {
  const { write, rows } = fixture(t);
  write('aaaa-original', [...parent, { type: 'cost-state', sessionId: 'aaaa-original', totalCostUSD: 1.50 }]);
  write('bbbb-copy', [...parent, { type: 'cost-state', sessionId: 'bbbb-copy', timestamp: at('02:00'), totalCostUSD: 0.75 }]);
  write('cccc-copy', [...parent, { type: 'cost-state', sessionId: 'aaaa-original', totalCostUSD: 1.50 }]);
  run();
  assert.deepEqual(rows().map(r => [+r.tokens_total, +r.turns, r.cost_usd]), [[2220, 1, '1.50'], [0, 0, '0.75']]);
  assert.equal(rows()[1].key, `bbbb-copy-${Date.parse(at('02:00'))}`);
  assert.equal(rows()[1].model, '');
});

test('a new fork retains replies appended to its parent after the first import', t => {
  const { write, rows, csv } = fixture(t);
  const a = [prompt('00:00', 'A'), reply('00:10', 'a')];
  const b = [...a, prompt('01:00', 'B'), reply('01:10', 'b')];
  write('aaaa', a);
  run();
  const first = csv();
  write('aaaa', b);
  write('bbbb', [...b, prompt('02:00', 'C'), reply('02:10', 'c')]);
  assert.deepEqual(run(), { sessions: 2, added: 1 });
  assert.ok(csv().startsWith(first));
  assert.deepEqual(rows().map(r => [+r.tokens_total, +r.turns]), [[1110, 1], [2220, 2]]);
  const imported = csv();
  assert.deepEqual(run(), { sessions: 2, added: 0 });
  assert.equal(csv(), imported);
});

// A receipt-less row written before the formula guard must still identify only its saved prefix.
for (const [project, name, protectedRow] of [
  ['shop', '@src/index.ts fix bug', false],
  ['-repo', '- fix bug', false],
  ['shop', '@src/index.ts, fix bug', false],
  ['shop', '@src/index.ts fix bug', true],
  ['shop', "'@literal title", false],
]) {
  test(`formula-shaped legacy prefix preserves fork usage (${project}, ${name}, protected: ${protectedRow})`, t => {
    const { write, csv, dir } = fixture(t);
    const first = [prompt('00:00', name), reply('00:10', 'first', 100)];
    write('aaaa', first, project);
    run();
    const file = path.join(dir, project + '.csv');
    let old = csv(project).replace(/,import_usage(?=\n)/, '').replace(/,v2\.[a-f0-9]{64}(?=\n)/g, '');
    if (!protectedRow) {
      if (/^[=+\-@]/.test(project)) old = old.replace(",'" + project, ',' + project);
      if (/^[=+\-@]/.test(name)) old = old.replace(",'" + name, ',' + name).replace(",\"'" + name, ',\"' + name);
    }
    fs.writeFileSync(file, old);
    const more = [...first, prompt('01:00', 'More'), reply('01:10', 'second', 200)];
    write('aaaa', more, project);
    write('bbbb', [...more, prompt('02:00', 'Fork'), reply('02:10', 'third', 50)], project);
    assert.deepEqual(run(), { sessions: 2, added: 1 });
    const { parseCsv } = require('../hooks/band/rows.mjs');
    const [, saved, fork] = parseCsv(csv(project));
    assert.deepEqual([+saved[7], +fork[7], +fork[8]], [1100, 2250, 250]);
  });
}

for (const legacy of [false, true]) {
  test(`renames and later partial snapshots preserve the billed prefix (legacy: ${legacy})`, t => {
    const { write, rows, csv, dir } = fixture(t);
    const a = [prompt('00:00', 'A'), reply('00:10', 'a')];
    write('aaaa', a);
    run();
    if (legacy) {
      const file = path.join(dir, 'shop.csv');
      fs.writeFileSync(file, csv().replace(/,import_usage(?=\n)/, '').replace(/,v2\.[a-f0-9]{64}(?=\n)/g, ''));
    }
    const original = csv().split('\n')[1];
    const partial = reply('02:05', 'c');
    delete partial.message.usage;
    const history = [...a, { type: 'custom-title', customTitle: 'Renamed' }, prompt('01:00', 'B'), reply('01:10', 'b'),
      prompt('02:00', 'C'), partial, reply('02:10', 'c')];
    write('aaaa', history);
    write('bbbb', [...history, prompt('03:00', 'D'), reply('03:10', 'd')]);
    run();
    assert.equal(csv().split('\n')[1], original);
    assert.deepEqual(rows().map(r => [+r.tokens_total, +r.turns]), [[1110, 1], [3330, 3]]);
  });
}

test('a fuller saved reply counts only its extra usage, once, even after the original is removed', t => {
  const { write, rows, csv } = fixture(t);
  const a = [prompt('00:00', 'A'), reply('00:10', 'a')];
  const file = write('aaaa', a);
  run();
  const original = csv();
  fs.unlinkSync(file);
  const b = [a[0], reply('00:10', 'a', 210), prompt('01:00', 'B'), reply('01:10', 'b')];
  write('bbbb', b);
  run();
  assert.ok(csv().startsWith(original));
  assert.deepEqual(rows().map(r => [+r.tokens_total, +r.tokens_output, +r.turns]), [[1110, 110, 1], [1210, 210, 1]]);
  write('cccc', [...b, prompt('02:00', 'C'), reply('02:10', 'c')]);
  run();
  assert.deepEqual(rows().map(r => [+r.tokens_total, +r.tokens_output, +r.turns]), [[1110, 110, 1], [1210, 210, 1], [1110, 110, 1]]);
});

for (const incremental of [false, true]) {
  test(`one updated reply keeps the same tokens, turns and price (incremental: ${incremental})`, t => {
    const { write, rows } = fixture(t);
    const a = [prompt('00:00', 'A'), reply('00:10', 'a', 100000)];
    write('aaaa', a);
    if (incremental) run();
    write('bbbb', [a[0], reply('00:10', 'a', 200000), prompt('01:00', 'B'), reply('01:10', 'b', 100000)]);
    run();
    const total = col => rows().reduce((sum, r) => sum + Number(r[col]), 0);
    assert.deepEqual([total('tokens_total'), total('tokens_output'), total('turns')], [302000, 300000, 2]);
    assert.equal(total('cost_usd'), 6); // Each row rounds its own $0.004 input charge to cents.
  });
}

test('one saved session in two project ledgers does not keep retrying the same write', t => {
  const { write, rows, dir } = fixture(t);
  write('prior', parent, 'aa');
  write('new', child, 'zz');
  fs.mkdirSync(dir, { recursive: true });
  for (const project of ['aa', 'zz']) {
    fs.writeFileSync(path.join(dir, project + '.csv'), CSV_HEADER + '\nprior-1,old,' + project + ',saved,0.01\n');
  }
  const mkdtemp = fs.mkdtempSync;
  let attempts = 0;
  t.mock.method(fs, 'mkdtempSync', (...args) => {
    assert.ok(++attempts < 4, 'unchanged ledger retried');
    return mkdtemp(...args);
  });
  assert.deepEqual(run(), { sessions: 2, added: 1 });
  assert.equal(rows('zz').length, 2);
});

test('a second live task for the same session preserves the first task receipt', t => {
  const { write, rows, csv, dir } = fixture(t);
  const a = [prompt('00:00', 'A'), reply('00:10', 'a')];
  const file = write('aaaa', a);
  run();
  fs.appendFileSync(path.join(dir, 'shop.csv'), 'aaaa-2,old,shop,Live,0.10,1,1,10,1,,,,,,full,model\n');
  fs.unlinkSync(file);
  const prior = csv();
  write('bbbb', [...a, prompt('01:00', 'B'), reply('01:10', 'b')]);
  run();
  assert.ok(csv().startsWith(prior));
  assert.deepEqual(rows().slice(-1).map(r => [+r.tokens_total, +r.turns]), [[1110, 1]]);
});

for (const keepParent of [false, true]) {
  test(`live writes retain receipt coverage when a fork arrives (parent available: ${keepParent})`, t => {
    const { upsertLedger } = require('../hooks/band/ledger');
    const { write, rows, csv, dir } = fixture(t);
    const a = [prompt('00:00', 'A'), reply('00:10', 'a')];
    const b = [...a, prompt('01:00', 'B'), reply('01:10', 'b')];
    const source = write('aaaa', a);
    run();
    const [first] = rows();
    const key = first.key;
    const live = [key, first.started, 'shop', 'Resumed A', '0.02', 2, '0.3', 2220, 220, '', '', '', '', '', 'full', first.model, ''].join(',');
    upsertLedger(path.join(dir, 'shop.csv'), CSV_HEADER, key, live, key, key);
    assert.equal(rows()[0].import_usage, first.import_usage);
    if (keepParent) write('aaaa', b);
    else fs.unlinkSync(source);
    const original = csv();
    write('bbbb', [...(keepParent ? b : a), prompt('02:00', 'C'), reply('02:10', 'c')]);
    run();
    assert.ok(csv().startsWith(original));
    assert.deepEqual(rows().map(r => [+r.tokens_total, +r.turns]), [[2220, 2], [1110, 1]]);
  });
}

test('the live writer saves new replies before the parent transcript is removed', t => {
  const { execFileSync } = require('node:child_process');
  const { write, rows, csv, dir } = fixture(t);
  const a = [prompt('00:00', 'A'), reply('00:10', 'a')];
  let history = a;
  const transcript = write('aaaa', a);
  run();
  const first = rows()[0];
  const file = path.join(dir, 'shop.csv');
  for (const [i, id] of ['b', 'c'].entries()) {
    history = [...history, prompt('0' + (i + 1) + ':00', id), reply('0' + (i + 1) + ':10', id)];
    write('aaaa', history);
    const turns = i + 2;
    const row = [first.key, first.started, 'shop', 'Resumed A', '0.03', turns, '0.5',
      turns * 1110, turns * 110, '', '', '', '', '', 'full', first.model, ''].join(',');
    execFileSync(process.execPath, [require.resolve('../hooks/band/ledger')], { input: JSON.stringify({
      file, header: CSV_HEADER, key: first.key, row, legacyKey: first.key, restoredKey: first.key, transcript,
    }) });
  }
  fs.unlinkSync(transcript);
  const original = csv();
  write('bbbb', [...history, prompt('03:00', 'D'), reply('03:10', 'd')]);
  run();
  assert.ok(csv().startsWith(original));
  assert.deepEqual(rows().map(r => [+r.tokens_total, +r.turns]), [[3330, 3], [1110, 1]]);
});

test('a receipt published from a different transcript directory invalidates the plan', t => {
  const { write, rows } = fixture(t);
  const a = [prompt('00:00', 'A'), reply('00:10', 'a')];
  const originalDir = process.env.CLAUDE_CONFIG_DIR;
  const parentFile = write('aaaa', a);
  const alternate = path.join(path.dirname(originalDir), 'other-claude');
  const projects = path.join(alternate, 'projects', 'shop');
  fs.mkdirSync(projects, { recursive: true });
  fs.renameSync(parentFile, path.join(projects, 'aaaa.jsonl'));
  write('bbbb', [...a, prompt('01:00', 'B'), reply('01:10', 'b')]);
  const mkdtemp = fs.mkdtempSync;
  const gate = t.mock.method(fs, 'mkdtempSync', (...args) => {
    gate.mock.restore();
    process.env.CLAUDE_CONFIG_DIR = alternate;
    try { run(); } finally { process.env.CLAUDE_CONFIG_DIR = originalDir; }
    return mkdtemp(...args);
  });
  assert.deepEqual(run(), { sessions: 1, added: 1 });
  assert.deepEqual(rows().map(r => [+r.tokens_total, +r.turns]), [[1110, 1], [1110, 1]]);
});

test('reply history stays outside the engine board size limit', t => {
  const { write, rows, csv } = fixture(t);
  // One oversized ID exercises the same storage boundary without a 72,000-record fixture.
  const id = 'a'.repeat(4 * 1024 * 1024);
  write('aaaa', [prompt('00:00', 'A'), reply('00:10', id)]);
  run();
  assert.ok(Buffer.byteLength(csv()) < 1024);
  write('bbbb', [prompt('00:00', 'Fork'), reply('00:10', id), reply('00:11', 'b')]);
  run();
  assert.deepEqual(rows().map(r => +r.tokens_total), [1110, 1110]);
});

test('a later update cannot verify missing tokens across the idle limit', async t => {
  const { write, board } = fixture(t);
  write('aaaa', parent);
  function log(second) {
    const first = priced('31:0' + second, 'worker' + second, 0);
    delete first.message.usage;
    return [prompt('01:00', 'Work'), first,
      { type: 'user', timestamp: at('32:0' + second), message: { content: [{ type: 'tool_result' }] } }];
  }
  for (const n of [0, 1]) write('aaaa/subagents/agent-w' + n, log(n));
  run();
  for (const n of [0, 1]) write('aaaa/subagents/agent-w' + n, [...log(n), priced('32:30', 'worker' + n, 42)]);
  const agents = (await board()).aaaa.agents;
  assert.deepEqual(agents.map(w => [w.started, w.logUsage?.tokens, w.logUsage?.agentMinutes]), [[null, null, 31], [null, null, 1]]);
  for (const n of [0, 1]) {
    const copy = log(n);
    copy[1] = priced('31:0' + n, 'worker' + n, 42);
    write('aaaa/subagents/agent-w' + n, copy, 'tree');
  }
  assert.ok((await board()).aaaa.agents.every(w => !w.started && w.logUsage?.tokens === null));
});

test('an explicit zero at the last saved reply survives the idle limit', async t => {
  const { write, board, rows, dir } = fixture(t);
  const source = write('aaaa', parent);
  for (const n of [0, 1]) {
    const id = 'worker' + n, first = priced('02:00', id, 0);
    delete first.message.usage;
    write('aaaa/subagents/agent-' + id, [prompt('01:00', 'Work'), first, priced('32:0' + n, id, 0)]);
  }
  run();
  const projects = path.dirname(path.dirname(source));
  const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key: rows()[0].key, restore: true });
  for (const chat of [restored, (await board()).aaaa]) {
    assert.deepEqual(chat.agents.map(w => [w.turns, w.tokens, w.agentMinutes]), [[1, 0, 31], [1, 0, 1]]);
  }
});

test('a receipt keeps a zero-token turn past the idle limit', async t => {
  const { write, board, rows, dir } = fixture(t);
  write('aaaa', parent);
  write('aaaa/subagents/agent-worker', [prompt('01:00', 'Work'), priced('31:01', 'worker', 0)]);
  const missing = priced('31:01', 'missing', 0);
  delete missing.message.usage;
  write('aaaa/subagents/agent-other', [prompt('01:00', 'Work'), missing]);
  run();
  const agents = (await board()).aaaa.agents;
  const detail = agents.find(w => w.id === 'worker');
  assert.deepEqual([detail.turns, detail.tokens, detail.agentMinutes], [1, 0, 0]);
  const other = agents.find(w => w.id === 'other');
  assert.deepEqual([other.logUsage?.turns, other.logUsage?.tokens, other.logUsage?.agentMinutes], [1, null, 0]);
  assert.ok(!other.started);
  for (const [name, first] of [['worker', priced('31:01', 'worker', 0)], ['other', missing]]) {
    write('aaaa/subagents/agent-' + name, [prompt('01:00', 'Work'), first, priced('31:31', first.message.id, 42)]);
  }
  const later = (await board()).aaaa.agents;
  assert.equal(later.find(w => w.id === 'worker').tokens, 0);
  assert.ok(!later.find(w => w.id === 'other').started);
  const copy = write('aaaa/subagents/agent-copy', [prompt('01:00', 'Work'), priced('31:01', 'missing', 0)]);
  fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'other' }));
  const updated = (await board()).aaaa.agents;
  assert.equal(updated.find(w => w.id === 'other').tokens, 0);
  assert.ok(!updated.find(w => w.id === 'copy').started);
  write('aaaa/subagents/agent-worker', [priced('31:01', 'worker', 0)]);
  const partial = async () => (await board()).aaaa.agents.find(w => w.id === 'worker');
  const verified = await partial();
  assert.deepEqual([verified.turns, verified.tokens, verified.agentMinutes], [0, 0, 0]);
  fs.unlinkSync(path.join(dir, 'import-usage', rows()[0].import_usage.slice(3) + '.json'));
  const log = await partial();
  assert.ok(!log.started);
  assert.deepEqual([log.logUsage?.turns, log.logUsage?.tokens, log.logUsage?.agentMinutes], [0, 0, 0]);
});

for (const mode of ['reply', 'error', 'both']) test('a token-only receipt keeps unverified time on the board for ' + mode, async t => {
  const { write, rows, tokensOnly, dir, board } = fixture(t);
  const source = write('aaaa', [prompt('00:00', 'Delegate'), priced('01:00', 'main', 11)]);
  const log = [prompt('00:10', 'Work')];
  if (mode !== 'error') log.push(priced('01:12', 'worker', 31));
  if (mode !== 'reply') log.push({ type: 'assistant', uuid: 'local-error',
    timestamp: at(mode === 'both' ? '02:10' : '01:10'), message: { model: '<synthetic>' } });
  write('aaaa/subagents/agent-worker', log);
  run();
  const [{ key }] = rows();
  // The old importer saved only the main minute. A 62-second reply rounds to the same value.
  tokensOnly('1.0');
  const [worker] = (await board()).aaaa.agents;
  assert.deepEqual([worker.logUsage?.turns, worker.logUsage?.tokens, worker.logUsage?.agentMinutes],
    [1, mode === 'error' ? 0 : 31, mode === 'both' ? 2 : mode === 'error' ? 1 : 62 / 60]);
  const projects = path.dirname(path.dirname(source));
  const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key, restore: true });
  assert.ok(!restored.agents[0].started);
});

for (const missing of [true, false]) test('token-only receipts share reply time and check each zero, missing ' + missing, async t => {
  const { write, tokensOnly, board } = fixture(t);
  write('aaaa', parent);
  const prefix = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)].map(r => ({ ...r, agentId: 'owner' }));
  write('aaaa/subagents/agent-owner', prefix);
  const last = priced('02:20', 'last', 0);
  if (missing) delete last.message.usage;
  const copy = write('aaaa/subagents/agent-child', [...prefix, { ...priced('01:50', 'shared', 31), agentId: 'owner' },
    priced('02:00', 'own', 11), toolResult, last]);
  fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  run();
  tokensOnly('0.2');
  const usage = (await board()).aaaa.agents.map(w => [w.id, w.logUsage?.tokens, w.logUsage?.agentMinutes * 60]);
  assert.deepEqual(usage.sort(), [['child', missing ? null : 11, 30], ['owner', 31, 50]]);
});

for (const mode of ['unlinked', 'partial', 'linked', 'wait']) test('a worktree copy keeps only its own time, ' + mode, async t => {
  const { write, rows, csv, tokensOnly, board, dir } = fixture(t);
  const source = write('aaaa', parent);
  const prefix = [prompt('01:00', 'Work'), priced('01:20', 'shared', 31)];
  const linked = mode === 'linked' || mode === 'wait';
  if (linked) for (const r of prefix) r.agentId = 'owner';
  write('aaaa/subagents/agent-owner', prefix);
  const child = [...prefix];
  if (linked) child.push({ ...toolResult, agentId: 'copy' });
  if (mode !== 'wait') child.push(priced('02:10', 'own', 11));
  const file = write('aaaa/subagents/agent-copy', child, 'tree');
  if (linked) fs.writeFileSync(file.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  run();
  if (mode === 'partial') write('aaaa/subagents/agent-owner', prefix.slice(1));
  const [{ key }] = rows();
  const projects = path.dirname(path.dirname(source));
  for (const format of ['timed', 'tokens', 'missing']) {
    if (format === 'tokens') tokensOnly('0.2');
    if (format === 'missing') fs.writeFileSync(path.join(dir, 'shop.csv'), csv().replace(rows()[0].import_usage, ''));
    const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key, restore: true });
    assert.deepEqual(restored.agents.filter(w => w.started).map(w => w.id), format === 'timed' ? ['owner'] : []);
    const agents = (await board()).aaaa.agents;
    const copy = agents.find(w => w.id === 'copy').logUsage;
    assert.deepEqual([copy?.tokens, copy?.agentMinutes * 60], mode === 'wait' ? [0, 40] : [11, 50], format);
  }
});

test('a worker found only in another worktree stays outside the import and resume totals', async t => {
  const { write, rows, tokensOnly, csv, dir, board } = fixture(t);
  const source = write('aaaa', [prompt('00:00', 'Main'), priced('03:00', 'main', 11)]);
  write('aaaa/subagents/agent-worker', [prompt('01:00', 'Work'), priced('02:00', 'worker', 31)], 'tree');
  run();
  const [{ key, tokens_total, agent_minutes }] = rows();
  assert.deepEqual([tokens_total, agent_minutes], ['11', '3.0']);
  const projects = path.dirname(path.dirname(source));
  for (const old of [false, true]) {
    if (old) tokensOnly('3.0');
    const before = csv();
    const [w] = (await board()).aaaa.agents;
    assert.deepEqual([w.logUsage?.turns, w.logUsage?.tokens, w.logUsage?.agentMinutes], [1, 31, 1]);
    const restored = await require('../hooks/band/threads').indexThreads(dir, projects, { key, restore: true });
    assert.ok(!restored.agents[0].started);
    assert.equal(csv(), before);
  }
});

test('a missing import receipt leaves worker logs visible only on the board', async t => {
  const { write, rows, csv, dir, board } = fixture(t);
  const source = write('aaaa', parent);
  const log = [prompt('01:00', 'Work'), priced('02:00', 'worker', 31)];
  const workerFile = write('aaaa/subagents/agent-worker', log);
  run();
  const original = csv(), [{ key, import_usage }] = rows();
  const file = path.join(dir, 'import-usage', import_usage.slice(3) + '.json');
  const data = fs.readFileSync(file);
  assert.equal((await board()).aaaa.agents[0].tokens, 31);
  fs.unlinkSync(file);
  const [detail] = (await board()).aaaa.agents;
  assert.equal(detail.tokens, null);
  assert.deepEqual([detail.logUsage?.turns, detail.logUsage?.tokens, detail.logUsage?.agentMinutes], [1, 31, 1]);
  const { navigation } = await import('../hooks/band/navigation.mjs');
  for (const tokens of [null, 0]) for (const [end, minutes] of [['02:00', 1], ['31:00', 30], ['31:01', 0]]) {
    const record = priced(end, 'worker', tokens);
    if (tokens === null) delete record.message.usage;
    write('aaaa/subagents/agent-worker', [log[0], record]);
    const chat = (await board()).aaaa;
    const tree = navigation([{ ...chat, id: 'aaaa', project: 'shop', started: rows()[0].started }]);
    const worker = tree.projects[0].children[0].children[0];
    assert.ok(worker.fromLog);
    assert.deepEqual(worker.rows.map(r => [r.turns, r.agentMinutes, r.tokens]), [[1, minutes, tokens]]);
    assert.ok(!chat.agents[0].started);
  }
  for (const [left, right, expected] of [[{}, {}, null], [{}, { input_tokens: 0 }, 0], [{ input_tokens: 0 }, {}, 0]]) {
    const record = usage => ({ ...log[1], message: { ...log[1].message, usage } });
    write('aaaa/subagents/agent-worker', [log[0], record(left)]);
    const other = write('aaaa/subagents/agent-worker', [log[0], record(right)], 'tree');
    assert.equal((await board()).aaaa.agents[0].logUsage.tokens, expected);
    fs.unlinkSync(other);
  }
  write('aaaa/subagents/agent-worker', log);
  const { indexThreads } = require('../hooks/band/threads'), projects = path.dirname(path.dirname(source));
  const restored = await indexThreads(dir, projects, { key, restore: true });
  assert.ok(restored.agents.every(w => !w.started));
  await indexThreads(dir, projects, { key, transcript: source, workers: [] });
  write('aaaa/subagents/agent-running', [prompt('03:00', 'New'), priced('04:00', 'new', 11)]);
  assert.deepEqual((await board()).aaaa.agents.filter(w => w.logUsage).map(w => w.id), ['worker']);
  fs.unlinkSync(workerFile);
  assert.ok((await board()).aaaa.agents.every(w => !w.logUsage));
  write('aaaa/subagents/agent-worker', log);
  assert.deepEqual((await board()).aaaa.agents.filter(w => w.logUsage).map(w => w.logUsage.tokens), [31]);
  fs.writeFileSync(file, data);
  write('aaaa/subagents/agent-worker', [...log, prompt('03:00', 'Later'), priced('04:00', 'later', 11)]);
  const saved = (await board()).aaaa.agents.find(w => w.id === 'worker');
  assert.equal(saved.tokens, 31);
  assert.equal(saved.logUsage, undefined);
  fs.unlinkSync(file);
  fs.unlinkSync(workerFile);
  assert.ok((await board()).aaaa.agents.every(w => !w.started && !w.logUsage));
  write('aaaa/subagents/agent-worker', log);
  const resumed = await indexThreads(dir, projects, { key, restore: true });
  assert.ok(resumed.agents.every(w => !w.started));
  assert.deepEqual(resumed.agents.filter(w => w.logUsage).map(w => w.id), ['worker']);
  assert.equal(csv(), original);
  // The old receipt can return after another worker has completed a live turn.
  const [first] = rows();
  const row = [key, first.started, 'shop', 'Resume', first.cost_usd, 1, '2.2', +first.tokens_total + 11,
    first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
  const paid = { id: 'running', started: first.started, turns: 1, tokens: 11, agentMinutes: 1 };
  const updated = require('../hooks/band/ledger').upsertLedger(path.join(dir, 'shop.csv'), CSV_HEADER, key, row);
  await indexThreads(dir, projects, { key, row: updated, transcript: source, agentId: paid.id, workers: [paid] });
  fs.writeFileSync(file, data);
  const after = (await board()).aaaa.agents;
  assert.equal(after.find(w => w.id === 'worker').logUsage?.tokens, 31);
  assert.deepEqual(after.filter(w => w.started).map(w => [w.id, w.tokens]), [['running', 11]]);
  fs.unlinkSync(file);
  assert.equal((await board()).aaaa.agents.find(w => w.id === 'worker').logUsage?.tokens, 31);
  const child = write('aaaa/subagents/agent-running', [...log, prompt('03:00', 'New'), priced('04:00', 'new', 11)]);
  fs.writeFileSync(child.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'worker' }));
  fs.writeFileSync(file, data);
  const verified = (await board()).aaaa.agents;
  assert.equal(verified.find(w => w.id === 'worker').tokens, 31);
  assert.equal(verified.find(w => w.id === 'running').tokens, 11);
  fs.unlinkSync(file);
  const again = await indexThreads(dir, projects, { key, restore: true });
  assert.equal(again.agents.find(w => w.id === 'worker').logUsage?.tokens, 31);
  assert.deepEqual(again.agents.filter(w => w.started).map(w => w.id), ['running']);
});

test('a restored receipt and parent log retire the cached copy of the same turn', async t => {
  const { write, rows, dir, board } = fixture(t);
  const source = write('aaaa', parent);
  const log = [prompt('01:00', 'Work'), priced('02:00', 'worker', 31)];
  const owner = write('aaaa/subagents/agent-owner', log);
  const copy = write('aaaa/subagents/agent-copy', log);
  fs.writeFileSync(copy.replace('.jsonl', '.meta.json'), JSON.stringify({ parentAgentId: 'owner' }));
  run();
  const [first] = rows();
  const receipt = path.join(dir, 'import-usage', first.import_usage.slice(3) + '.json');
  const data = fs.readFileSync(receipt);
  fs.unlinkSync(receipt);
  fs.unlinkSync(owner);
  const usage = async () => (await board()).aaaa.agents.filter(w => w.started || w.logUsage).map(w => [w.id, w.tokens ?? w.logUsage.tokens]);
  assert.deepEqual(await usage(), [['copy', 31]]);
  const row = [first.key, first.started, 'shop', 'Resume', first.cost_usd, 2, '1.4', +first.tokens_total + 11,
    first.tokens_output, '', '', '', '', '', 'full', first.model, ''].join(',');
  const updated = require('../hooks/band/ledger').upsertLedger(path.join(dir, 'shop.csv'), CSV_HEADER, first.key, row);
  await require('../hooks/band/threads').indexThreads(dir, path.dirname(path.dirname(source)), {
    key: first.key, row: updated, transcript: source, workers: [],
  });
  fs.writeFileSync(receipt, data);
  write('aaaa/subagents/agent-owner', log);
  const refreshed = await usage();
  fs.unlinkSync(path.join(dir, 'board-threads.json'));
  assert.deepEqual(refreshed, await usage());
  assert.deepEqual(refreshed, [['owner', 31]]);
});

test('a damaged receipt prevents new charges until its original contents are restored', t => {
  const { write, rows, csv, dir } = fixture(t);
  write('aaaa', parent);
  run();
  const original = csv();
  const hash = rows()[0].import_usage.slice(3);
  const file = path.join(dir, 'import-usage', hash + '.json');
  const data = fs.readFileSync(file);
  write('bbbb', child);
  fs.writeFileSync(file, '[]');
  assert.throws(run, /Invalid import receipt/);
  assert.equal(csv(), original);
  fs.writeFileSync(file, data);
  assert.deepEqual(run(), { sessions: 2, added: 1 });
  assert.equal(+rows()[1].tokens_total, 1110);
});

test('a later charge can cover new work when an existing row paid its full price', t => {
  const { write, rows, csv } = fixture(t);
  const a = [prompt('00:00', 'A, "quoted"'), priced('00:10', 'x', 250000)];
  const b = [...a, prompt('01:00', 'B'), priced('01:10', 'y', 250000)];
  write('aaaa', a);
  run();
  const prior = csv();
  write('bbbb', b);
  write('cccc', [...b, prompt('02:00', 'C'), priced('02:10', 'z', 10000),
    { type: 'cost-state', sessionId: 'cccc', totalCostUSD: 1.04 }]);
  assert.deepEqual(run(), { sessions: 3, added: 2 });
  assert.ok(csv().startsWith(prior));
  assert.deepEqual(rows().slice(1).map(r => [+r.tokens_total, +r.turns, r.cost_usd]), [
    [250000, 1, '0.00'], [10000, 1, '1.04'],
  ]);
});

test('retrying a partial import uses each shared cost allowance once across projects', t => {
  const { write, rows, dir } = fixture(t);
  const a = reply('00:10', 'a', 50000);
  const b = reply('00:10', 'b', 50000);
  write('aaaa', [prompt('00:00', 'A'), a], 'a');
  write('bbbb', [prompt('00:00', 'B'), b], 'b');
  write('cccc', [prompt('00:00', 'Both'), a, b,
    { type: 'cost-state', sessionId: 'cccc', totalCostUSD: 1 }], 'c');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(dir, 'b.csv')) throw new Error('test write failure');
    return rename(from, to);
  });
  assert.throws(run, /test write failure/);
  const first = rows('a')[0];
  fs.renameSync = rename;
  run();
  assert.deepEqual(rows('a')[0], first);
  assert.deepEqual(['a', 'b', 'c'].map(p => rows(p)[0].cost_usd), ['0.00', '1.00', '1.00']);
});

test('a failed parent or fork write can be retried across projects', t => {
  const { write, rows, dir } = fixture(t);
  write('bbbb-fork', child, 'a-fork');
  write('aaaa-parent', parent, 'z-parent');
  const rename = fs.renameSync;
  let failProject = 'z-parent';
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === path.join(dir, failProject + '.csv')) throw new Error('test write failure');
    return rename(from, to);
  });
  assert.throws(run, /test write failure/);
  assert.ok(!fs.existsSync(path.join(dir, 'a-fork.csv')));
  failProject = 'a-fork';
  assert.throws(run, /test write failure/);
  failProject = null;
  assert.deepEqual(run(), { sessions: 2, added: 1 });
  assert.equal(+rows('z-parent')[0].tokens_total + +rows('a-fork')[0].tokens_total, 3330);
});

test('an append between the scan and ledger write keeps turns and usage on one snapshot', t => {
  const { write, rows } = fixture(t);
  write('aaaa-parent', parent);
  const file = write('bbbb-child', child);
  const mkdtemp = fs.mkdtempSync;
  t.mock.method(fs, 'mkdtempSync', (...args) => {
    fs.mkdtempSync = mkdtemp;
    fs.appendFileSync(file, [prompt('02:00', 'Later'), reply('02:10', 'later')].map(r => JSON.stringify(r)).join('\n') + '\n');
    return mkdtemp(...args);
  });
  run();
  assert.deepEqual(rows().map(r => [+r.tokens_total, +r.turns]), [[2220, 1], [1110, 1]]);
});
