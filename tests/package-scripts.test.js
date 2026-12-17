#!/usr/bin/env node

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

test('root npm test covers bundled subprojects', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  assert.match(packageJson.scripts.test, /npm test --prefix pi-extension/);
});

test('publishing gates OIDC access on tests and pins executable dependencies', () => {
  const publish = fs.readFileSync(path.join(root, '.github', 'workflows', 'publish.yml'), 'utf8').replace(/\r\n/g, '\n');
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'test.yml'), 'utf8').replace(/\r\n/g, '\n');
  const bench = fs.readFileSync(path.join(root, '.github', 'workflows', 'benchmark.yml'), 'utf8').replace(/\r\n/g, '\n');

  assert.match(ci, /^  workflow_call:$/m);
  assert.doesNotMatch(ci, /^    tags:/m, 'tag tests are run by the publishing workflow');
  assert.match(publish, /^  test:\n    uses: \.\/\.github\/workflows\/test\.yml$/m);
  assert.match(publish, /^  publish:\n    needs: test$/m);
  assert.match(publish, /^permissions:\n  contents: read\n\n/m);
  assert.match(publish, /^    permissions:\n      contents: read\n      id-token: write$/m);
  assert.equal((publish.match(/^\s*id-token:/gm) || []).length, 1);
  assert.doesNotMatch(ci, /id-token:/);
  assert.doesNotMatch(bench, /id-token:/);
  assert.match(bench, /^permissions:\n  contents: read\n\n/m);
  assert.match(bench, /npm install -g @anthropic-ai\/claude-code@\d+\.\d+\.\d+(?:\r?\n|$)/);
  for (const runBlock of bench.matchAll(/^        run: \|\n(?:          .*\n)+/gm)) {
    assert.doesNotMatch(runBlock[0], /\$\{\{\s*inputs\./, 'pass workflow_dispatch inputs via env, not shell interpolation');
  }
  assert.match(publish, /npm install -g npm@\d+\.\d+\.\d+(?:\r?\n|$)/);

  for (const workflow of [publish, ci, bench]) {
    for (const action of workflow.matchAll(/^\s+- uses: (.+)$/gm)) {
      assert.match(action[1], /^actions\/[\w-]+@[a-f0-9]{40} # v\d+\.\d+\.\d+\r?$/);
    }
  }
});
