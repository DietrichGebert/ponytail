#!/usr/bin/env node
// The version guard runs before every release publish. It must cover every
// version-bearing manifest, including the Hermes plugin.yaml, and fail on
// drift, bad semver and mismatched release tags.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const script = path.join(root, 'scripts', 'check-versions.js');
const FILES = [
  '.claude-plugin/plugin.json',
  '.codex-plugin/plugin.json',
  '.devin-plugin/plugin.json',
  '.github/plugin/plugin.json',
  '.qoder-plugin/plugin.json',
  'gemini-extension.json',
  'plugin.yaml',
  'package.json',
];

function run(file, env = {}) {
  return spawnSync(process.execPath, [file], {
    encoding: 'utf8',
    env: { ...process.env, GITHUB_REF_TYPE: '', GITHUB_REF_NAME: '', ...env },
  });
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-versions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const rel of [...FILES, 'scripts/check-versions.js']) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.copyFileSync(path.join(root, rel), path.join(dir, rel));
  }
  return {
    dir,
    file: path.join(dir, 'scripts', 'check-versions.js'),
    version: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version,
  };
}

test('the real version guard covers plugin.yaml and passes', () => {
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  const res = run(script);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), `All 8 version files pinned at ${version}.`);
});

test('a plugin.yaml version drift or invalid YAML version fails the guard', (t) => {
  const { dir, file, version } = fixture(t);
  assert.equal(run(file).status, 0);

  const pluginYaml = path.join(dir, 'plugin.yaml');
  const original = fs.readFileSync(pluginYaml, 'utf8');
  assert.match(original, new RegExp(`^version:\\s*${version.replace(/\./g, '\\.')}\\s*$`, 'm'));

  fs.writeFileSync(pluginYaml, original.replace(/^version:.*$/m, 'version: 0.0.0'));
  let res = run(file);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Version mismatch/);
  assert.match(res.stderr, /plugin\.yaml/);

  fs.writeFileSync(pluginYaml, original.replace(/^version:.*$/m, 'version: "latest"'));
  res = run(file);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /plugin\.yaml: version must be a pinned X\.Y\.Z semver/);

  fs.writeFileSync(pluginYaml, original.replace(/^version:.*$/m, 'name: ponytail'));
  res = run(file);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /plugin\.yaml: version must be a pinned X\.Y\.Z semver, got undefined/);
});

test('a release tag must match the version in every manifest, plugin.yaml included', (t) => {
  const { file, version } = fixture(t);
  assert.equal(run(file, { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: `v${version}` }).status, 0);

  const res = run(file, { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v9.9.9' });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /release tag v9\.9\.9 does not match version/);
});
