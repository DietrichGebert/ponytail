#!/usr/bin/env node
// compare.py's pass metric must agree with run.py's aggregate: a crashed cell
// ({"error": ...}) counts as failed instead of being dropped from the mean.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');

// On Windows `python3` can be the Store-alias stub that fails even with Python installed.
let pythonCmd;
function pythonExe() {
  if (pythonCmd) return pythonCmd;
  for (const cmd of ['python3', 'python']) {
    if (spawnSync(cmd, ['-c', 'import sys'], { encoding: 'utf8' }).status === 0) return (pythonCmd = cmd);
  }
  return (pythonCmd = 'python3');
}

function python(args) {
  return spawnSync(pythonExe(), args, { cwd: root, encoding: 'utf8' });
}

test('compare counts a crashed benchmark cell as failed instead of dropping it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-compare-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const a = path.join(dir, 'a'), b = path.join(dir, 'b');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  fs.writeFileSync(path.join(a, 'results.json'), JSON.stringify({ results: [
    { task: 't', arm: 'ponytail', model: 'm', correct: 1, safe: 1, total_loc: 10 },
    { task: 't', arm: 'ponytail', model: 'm', error: 'boom' },
  ] }));
  fs.writeFileSync(path.join(b, 'results.json'), JSON.stringify({ results: [
    { task: 't', arm: 'ponytail2', model: 'm', correct: 1, safe: 1, total_loc: 10 },
    { task: 't', arm: 'ponytail2', model: 'm', correct: 1, safe: 1, total_loc: 10 },
  ] }));
  const res = python(['benchmarks/agentic/compare.py', a, b, '--a', 'ponytail', '--b', 'ponytail2']);
  assert.equal(res.status, 0, res.stderr);
  const row = res.stdout.split('\n').find((line) => /^\s+pass\s/.test(line));
  assert.ok(row, `pass row missing from output:\n${res.stdout}`);
  const [, wins, losses, ties] = row.trim().split(/\s+/);
  // 0.5 pass rate vs 1.0: B wins. Before the fix the crashed cell was dropped and the task tied.
  assert.deepEqual([wins, losses, ties], ['1', '0', '0'], res.stdout);
});

test('compare keeps answer-judge rows out of the pass metric', () => {
  const script = [
    'import json, sys',
    'sys.path.insert(0, "benchmarks/agentic")',
    'import compare',
    'cells = [',
    '  {"task": "t", "arm": "a", "correct": 1, "safe": 1},',
    '  {"task": "t", "arm": "a", "correct": 1, "safe": 0},',
    '  {"task": "t", "arm": "a", "error": "boom"},',
    '  {"task": "t", "arm": "a", "accuracy": 3},',
    ']',
    'print(json.dumps([compare.METRICS["pass"][0](c) for c in cells]))',
  ].join('\n');
  const res = python(['-c', script]);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(JSON.parse(res.stdout), [1, 0, 0, null]);
});
