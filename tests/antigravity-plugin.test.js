#!/usr/bin/env node
// Smoke test for the Antigravity Desktop / CLI plugin manifest (root plugin.json).
// Antigravity renders displayName, description, suggestedPrompts, and a relative
// square logo path in its Customizations / Plugins UI, and silently drops unknown
// top-level keys or URL/absolute logo paths.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const ALLOWED_KEYS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'author',
  'homepage',
  'repository',
  'suggestedPrompts',
  'disabled',
]);

test('Antigravity plugin manifest declares UI metadata and a square local logo', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'ponytail');
  assert.equal(manifest.displayName, 'Ponytail');
  assert.ok(manifest.description && manifest.description.length > 0);

  for (const key of Object.keys(manifest)) {
    assert.ok(ALLOWED_KEYS.has(key), `unsupported Antigravity top-level field: ${key}`);
  }

  assert.ok(Array.isArray(manifest.suggestedPrompts));
  assert.ok(manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3);

  assert.ok(manifest.logo && !manifest.logo.startsWith('/') && !/^https?:\/\//i.test(manifest.logo));
  const logoBuf = fs.readFileSync(path.join(root, manifest.logo));
  assert.equal(logoBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'logo must be a PNG');
  const width = logoBuf.readUInt32BE(16);
  const height = logoBuf.readUInt32BE(20);
  assert.equal(width, height, 'Antigravity center-crops non-square plugin logos');
  assert.ok(width >= 128, 'logo should be at least 128x128');
});
