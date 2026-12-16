#!/usr/bin/env node
// The README tells users to run `node scripts/uninstall.js`, so the npm package
// must actually ship it. Guard the files entry so it can't silently drop out.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

test('npm package ships the advertised cleanup script', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(
    pkg.files.includes('scripts/uninstall.js'),
    'package.json "files" must include scripts/uninstall.js (README tells users to run it)',
  );
  // And the file it points at must exist.
  assert.ok(
    fs.existsSync(path.join(root, 'scripts', 'uninstall.js')),
    'scripts/uninstall.js is listed in files but missing on disk',
  );
});

test('Claude keeps webhook task names off by default', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.userConfig.sendNames.default, false);
});

// Codex fingerprints the installed plugin directory, .git included, so a Git
// marketplace entry re-prompts for hook approval whenever main moves after a
// release. Installing the published npm tarball gives one byte-identical bundle
// per version instead (#1653).
test('Codex marketplace installs the published npm package, not a moving git checkout', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const marketplace = JSON.parse(fs.readFileSync(path.join(root, '.agents', 'plugins', 'marketplace.json'), 'utf8'));
  const entry = marketplace.plugins.find((plugin) => plugin.name === 'ponytail');
  assert.ok(entry, 'marketplace must list the ponytail plugin');
  assert.equal(entry.source.source, 'npm', 'marketplace must install a versioned bundle, not a git ref');
  assert.equal(entry.source.package, pkg.name);
  assert.equal(entry.source.version, pkg.version, 'marketplace version must match the release');

  // The npm tarball is the Codex plugin now, so it must carry the manifest and
  // everything that manifest points at.
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.codex-plugin', 'plugin.json'), 'utf8'));
  const shipped = (target) => {
    const rel = target.replace(/^\.\//, '');
    return pkg.files.some((entry) => entry === rel || (entry.endsWith('/') && rel.startsWith(entry)));
  };
  for (const target of ['.codex-plugin/plugin.json', manifest.skills, manifest.hooks,
    manifest.interface.composerIcon, manifest.interface.logo]) {
    assert.ok(shipped(target), `package.json "files" must ship ${target} for the Codex plugin`);
  }
});
