const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const script = path.join(__dirname, '..', 'hooks', 'ponytail-jcode-band.js');
// The band's helpers are TypeScript, which older Node versions cannot load.
const skip = process.features.typescript ? false : 'needs Node 22.18 or later';

const at = s => new Date(Date.UTC(2026, 11, 24, 10, 0, s)).toISOString();
let ids = 0;
const message = (role, s, content, extra) => ({ id: `m${ids++}`, role, timestamp: at(s), content, ...extra });
const prompt = (s, text) => message('user', s, [{ type: 'text', text }]);
const activated = s => message('user', s, [{ type: 'text', text: '<system-reminder>\n# Active Skill\n\n# Skill: ponytail\n\nLazy senior dev mode\n</system-reminder>' }], { display_role: 'system' });
const reply = (s, usage, ...tools) => message('assistant', s,
  [{ type: 'text', text: 'ok' }, ...tools.map(([id, name, input]) => ({ type: 'tool_use', id, name, input }))],
  { token_usage: usage });
const result = (s, id, content) => message('user', s, [{ type: 'tool_result', tool_use_id: id, content }]);
const usage = { prompt_tokens: 1e6, input_tokens: 5e5, output_tokens: 1e5, cache_read_input_tokens: 5e5 };

function start(t, saved) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-jcode-'));
  const sessions = path.join(home, 'sessions'), project = path.join(home, 'my app');
  fs.mkdirSync(sessions);
  fs.mkdirSync(project);
  const file = path.join(sessions, 'ses_1');
  const save = messages => fs.writeFileSync(`${file}.json`, JSON.stringify({ created_at: at(0), model: 'claude-opus-5-5', messages }));
  save(saved);
  // An empty PATH: no git, and no browser when the test clicks Board.
  const child = spawn(process.execPath, [script], {
    cwd: project, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: home, Path: home, JCODE_HOME: home, XDG_CONFIG_HOME: home, JCODE_STATUS_SESSION_ID: 'ses_1' },
  });
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', d => { out += d; });
  child.stderr.setEncoding('utf8').on('data', d => { err += d; });
  t.after(async () => {
    child.stdin.end(); // jcode closes stdin when it no longer wants the rows.
    if (child.exitCode === null) await new Promise(done => child.once('exit', done));
    fs.rmSync(home, { recursive: true, force: true });
  });
  const latest = () => out.trimEnd().split('\n').at(-1);
  async function until(check, what) {
    for (const end = Date.now() + 15000; Date.now() < end; await new Promise(r => setTimeout(r, 25))) {
      if (check()) return;
    }
    assert.fail(`no ${what}\nrows: ${latest()}\nstderr: ${err}`);
  }
  const shows = text => until(() => latest() && JSON.parse(latest()).rows.map(row => row.map(i => i.text ?? '|').join(' ')).join('\n').includes(text), text);
  return {
    home, save, shows, until,
    items: () => JSON.parse(latest()).rows.flat(),
    append: (messages, model = 'claude-opus-5-5') => fs.appendFileSync(`${file}.journal.jsonl`, JSON.stringify({ meta: { model }, append_messages: messages }) + '\n'),
    raw: text => fs.appendFileSync(`${file}.journal.jsonl`, text),
    click: id => child.stdin.write(JSON.stringify({ click: id }) + '\n'),
  };
}

test('the jcode band counts a session, follows it and records it', { skip }, async t => {
  // $2 input + $0.10 cache read + $2 output per reply.
  const saved = [prompt(0, 'Fix the parser'), reply(30, usage)];
  const s = start(t, saved);
  await s.shows('● off $4.10 last $4.10 30s | Review Audit Board Details');

  const next = [activated(59), prompt(60, 'ultra'),
    reply(70, usage, ['t1', 'bash', { command: 'npm test' }]), result(75, 't1', '# pass 3\n# fail 1\n\nExit code: 1')];
  s.append(next);
  await s.shows('● ultra $8.20 last $4.10 40s ✗ 1 failed |');
  s.append([reply(80, usage, ['t2', 'edit', { file_path: 'a.js' }]), result(81, 't2', 'done')]);
  await s.shows('tests stale');

  // A fold into the saved file repeats messages. A half-written line waits for its end.
  const last = JSON.stringify({ meta: { model: 'claude-opus-5-5' }, append_messages: [reply(90, usage)] });
  s.raw(last.slice(0, 40));
  s.save([...saved, ...next]);
  s.raw(last.slice(40) + '\n');
  await s.shows('● ultra $16.40 last $12.30 1m 0s');

  const ledger = path.join(s.home, 'ponytail', 'band', 'my_app.csv');
  await s.until(() => fs.existsSync(ledger) && fs.readFileSync(ledger, 'utf8').includes(',16.40,2,'), 'ledger row');
  const rows = fs.readFileSync(ledger, 'utf8').trim().split('\n');
  assert.equal(rows.length, 2, 'one row per session');
  assert.match(rows[1], /^ses_1-\d+,[^,]+,my app,Fix the parser,16\.40,2,1\.0,/);

  s.click('details');
  await s.shows('off lite full ultra | Copy Review Audit Board Compact\ncost $16.40');
  assert.deepEqual(s.items().filter(i => i.tone === 'accent').map(i => i.text), ['ultra']);
  assert.match(s.items().find(i => i.text === 'Copy').copy, /^## Fix the parser\n/);
  s.click('board');
  await s.until(() => fs.existsSync(path.join(s.home, 'ponytail', 'band', 'board.html')), 'board');
});

test('the jcode band shows tokens instead of a guessed cost', { skip }, async t => {
  const s = start(t, []);
  await s.shows('● off');
  s.append([prompt(0, 'stop ponytail'), reply(5, usage)], 'gpt-6');
  await s.shows('● off 1.1M tokens 5s |');
  const ledger = path.join(s.home, 'ponytail', 'band', 'my_app.csv');
  await s.until(() => fs.existsSync(ledger), 'ledger row');
  assert.match(fs.readFileSync(ledger, 'utf8'), /,stop ponytail,,1,/, 'cost stays empty');
});
