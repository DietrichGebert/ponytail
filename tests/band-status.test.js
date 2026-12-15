const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { CSV_HEADER } = require('../hooks/ponytail-band-import');

const ago = ms => new Date(Date.now() - ms).toISOString();
const user = (ms, content = 'Do the thing') => ({
  type: 'user', timestamp: ago(ms), origin: { kind: 'human' }, message: { content },
});
const text = (ms, body, stop_reason = 'end_turn') => ({
  type: 'assistant', timestamp: ago(ms),
  message: { id: 'm' + ms + body.length, model: 'claude-opus-5-5', stop_reason, content: [{ type: 'text', text: body }] },
});
const tool = (ms, name) => ({
  type: 'assistant', timestamp: ago(ms),
  message: { id: 't' + ms, model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_1', name, input: {} }] },
});
const result = ms => ({
  type: 'user', timestamp: ago(ms),
  message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const band = path.join(dir, 'band'), projects = path.join(dir, 'projects');
  fs.mkdirSync(band, { recursive: true });
  fs.mkdirSync(projects, { recursive: true });
  const row = 'aaaa-1,2026-10-01 10:00,shop,Task,1.00,1,1.0,100,10,,,,,,full,claude-opus-5-5,';
  fs.writeFileSync(path.join(band, 'shop.csv'), CSV_HEADER + '\n' + row + '\n');
  function write(records, folder = '-work-shop') {
    const file = path.join(projects, folder, 'aaaa.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  async function status() {
    await require('../hooks/band/threads').indexThreads(band, projects);
    const index = JSON.parse(fs.readFileSync(path.join(band, 'board-threads.json'), 'utf8'));
    return index.aaaa?.status;
  }
  return { write, status };
}

test('a finished turn reads as done, a final question as waiting for input', async t => {
  const { write, status } = fixture(t);
  write([user(60000), text(30000, 'All fixed.')]);
  assert.equal(await status(), 'done');
  write([user(60000), text(30000, 'Which totals should I use?')]);
  assert.equal(await status(), 'waiting');
  write([user(60000), text(30000, 'Shall I ship it? ', null)]);
  assert.equal(await status(), 'running');
});

test('an unanswered prompt, tool result or pending tool reads as running', async t => {
  const { write, status } = fixture(t);
  write([user(60000), text(50000, 'Earlier step.'), user(5000, 'Next please')]);
  assert.equal(await status(), 'running');
  write([user(60000), tool(10000, 'Bash'), result(5000)]);
  assert.equal(await status(), 'running');
  write([user(60000), tool(5000, 'Edit')]);
  assert.equal(await status(), 'running');
});

test('a question tool or a tool call left pending reads as waiting for input', async t => {
  const { write, status } = fixture(t);
  write([user(60000), tool(5000, 'AskUserQuestion')]);
  assert.equal(await status(), 'waiting');
  write([user(60000), tool(5000, 'ExitPlanMode')]);
  assert.equal(await status(), 'waiting');
  write([user(600000), tool(180000, 'Bash')]);
  assert.equal(await status(), 'waiting');
});

test('sidechain records never decide the main thread status', async t => {
  const { write, status } = fixture(t);
  write([user(60000), text(30000, 'All fixed.'), { ...user(1000, 'Delegate'), isSidechain: true }]);
  assert.equal(await status(), 'done');
});

test('the newer transcript copy wins over an older worktree copy', async t => {
  const { write, status } = fixture(t);
  write([user(60000), text(30000, 'All fixed.')], '-work-old');
  write([user(60000), text(5000, 'Which totals should I use?')], '-work-new');
  assert.equal(await status(), 'waiting');
});

test('an old message with no stop_reason is a finished turn, a fresh one is still running', async t => {
  const { write, status } = fixture(t);
  write([user(600000), text(300000, 'All fixed.', null)]);
  assert.equal(await status(), 'done');
});

test('without a transcript there is no status to show', async t => {
  const { status } = fixture(t);
  assert.equal(await status(), undefined);
});
