#!/usr/bin/env node
// #1631: the output language setting. PONYTAIL_LANGUAGE wins over config.language;
// unset adds no instruction, so English stays the default.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { getLanguage } = require('../hooks/ponytail-config');
const { getPonytailInstructions } = require('../hooks/ponytail-instructions');

// Run fn with a private config dir and the given language sources.
function withLanguage({ env, config }, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-language-'));
  const saved = { PONYTAIL_LANGUAGE: process.env.PONYTAIL_LANGUAGE, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  if (env === undefined) delete process.env.PONYTAIL_LANGUAGE;
  else process.env.PONYTAIL_LANGUAGE = env;
  process.env.XDG_CONFIG_HOME = dir;
  if (config !== undefined) {
    fs.mkdirSync(path.join(dir, 'ponytail'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ponytail', 'config.json'), JSON.stringify(config));
  }
  try {
    return fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('language: unset means English and adds no instruction', () => {
  withLanguage({}, () => {
    assert.equal(getLanguage(), '');
    assert.ok(!getPonytailInstructions('full').includes('Write your reply'));
  });
});

test('language: the env var is used', () => {
  withLanguage({ env: 'Polish' }, () => {
    assert.equal(getLanguage(), 'Polish');
    assert.match(getPonytailInstructions('full'), /in Polish/);
  });
});

test('language: the config field is used when the env var is unset', () => {
  withLanguage({ config: { language: 'German' } }, () => {
    assert.equal(getLanguage(), 'German');
    assert.match(getPonytailInstructions('lite'), /in German/);
  });
});

test('language: the env var wins over the config field', () => {
  withLanguage({ env: 'Polish', config: { language: 'German' } }, () => {
    assert.equal(getLanguage(), 'Polish');
    assert.match(getPonytailInstructions('full'), /in Polish/);
  });
});

test('language: review mode carries it too', () => {
  withLanguage({ env: 'Polish' }, () => {
    assert.match(getPonytailInstructions('review'), /in Polish/);
  });
});
