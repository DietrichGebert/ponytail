const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildMap } = require('../hooks/ponytail-map');

const declarations = [
  ['function* compact() {}', 'compact'],
  ['function * spaced() {}', 'spaced'],
  ['function*joined() {}', 'joined'],
  ['function *leftJoined() {}', 'leftJoined'],
  ['async function * stream() {}', 'stream'],
  ['async function*asyncJoined() {}', 'asyncJoined'],
  ['function ordinary() {}', 'ordinary'],
];

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-generators-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the codebase map retains exported generators with every star spacing', (t) => {
  const dir = fixture(t);
  for (const [index, [declaration]] of declarations.entries()) {
    fs.writeFileSync(path.join(dir, `generator${index}.js`), `export ${declaration}\n`);
  }
  fs.writeFileSync(path.join(dir, 'default.mjs'), 'export default async function *defaultStream() {}\n');
  const map = buildMap(dir);
  for (const name of [...declarations.map(([, name]) => name), 'defaultStream']) {
    assert.match(map, new RegExp(`\\b${name}\\b`), name);
  }
});

test('the startup git grep and shared definition rules retain plain and exported generators', async (t) => {
  const { GREP_DEFS, DEF_PATHS, DEF_PATH_ENV, definitionRules } = await import('../hooks/band/definition-search.mjs');
  const dir = fixture(t);
  const git = args => execFileSync('git', ['-c', 'core.excludesFile=' + os.devNull, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, ...DEF_PATH_ENV },
  });
  git(['init', '-q']);
  const rows = [...declarations, ...declarations.map(([text, name]) => [`export ${text.replace(name, `exported_${name}`)}`, `exported_${name}`])];
  fs.writeFileSync(path.join(dir, 'generators.js'), rows.map(([text]) => text).join('\n') + '\n');
  const hits = git(['grep', '-I', '--untracked', '-nE', GREP_DEFS, '--', ...DEF_PATHS]).trimEnd().split('\n');
  assert.equal(hits.length, rows.length, 'the grep must admit every declaration before parsing');
  const found = hits.flatMap(hit => {
    const [, file, text] = /^([^:]+):\d+:(.*)$/.exec(hit);
    return definitionRules(file).flatMap(rule => [...text.matchAll(rule)].map(match => match[1]));
  });
  assert.deepEqual(found.sort(), rows.map(([, name]) => name).sort());
  for (const line of ['const expression = function* hidden() {}', 'functionality()', 'functionValue()']) {
    assert.equal(definitionRules('generators.js').some(rule => [...line.matchAll(rule)].length > 0), false, line);
  }
});
