const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildMap } = require('../hooks/ponytail-map');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-generators-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the codebase map keeps exported generator declarations with every star spacing', (t) => {
  const dir = fixture(t);
  const declarations = [
    'export function* compact() {}',
    'export function * spaced() {}',
    'export function*joined() {}',
    'export async function * stream() {}',
    'export async function*asyncStream() {}',
    'export default function * defaultStream() {}',
    'export function ordinary() {}',
  ];
  declarations.forEach((declaration, i) => fs.writeFileSync(path.join(dir, `generator${i}.js`), declaration + '\n'));
  const map = buildMap(dir);
  for (const name of ['compact', 'spaced', 'joined', 'stream', 'asyncStream', 'defaultStream', 'ordinary']) {
    assert.match(map, new RegExp(`\\b${name}\\b`), name);
  }
});

test('the startup grep and shared rules keep plain, exported and method generators', async (t) => {
  const { GREP_DEFS, DEF_PATHS, DEF_PATH_ENV, definitionRules } = await import('../hooks/band/definition-search.mjs');
  const dir = fixture(t);
  const git = args => execFileSync('git', ['-c', 'core.excludesFile=' + os.devNull, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, ...DEF_PATH_ENV },
  });
  git(['init', '-q']);
  const kept = [
    ['function* compact() {}', 'compact'],
    ['function * spaced() {}', 'spaced'],
    ['function*joined() {}', 'joined'],
    ['async function * stream() {}', 'stream'],
    ['async function*asyncJoined() {}', 'asyncJoined'],
    ['function ordinary() {}', 'ordinary'],
    ['export function* exportedCompact() {}', 'exportedCompact'],
    ['export function * exportedSpaced() {}', 'exportedSpaced'],
    ['export async function* exportedStream() {}', 'exportedStream'],
    ['export default function * exportedDefault() {}', 'exportedDefault'],
    ['*items() {}', 'items'],
    ['async *entries() {}', 'entries'],
  ];
  const dropped = ['const expression = function* hidden() {}', 'functionality()', 'functionValue()', 'regular() {}'];
  fs.writeFileSync(path.join(dir, 'generators.js'), [...kept.map(([line]) => line), ...dropped].join('\n') + '\n');
  const grep = ['grep', '-I', '--untracked', '-nE', GREP_DEFS, '--', ...DEF_PATHS];
  const rows = git(grep).trimEnd().split('\n');
  assert.equal(rows.length, kept.length, 'the startup grep must admit every declaration and method');
  const found = rows.flatMap(row => {
    const [, file, text] = /^([^:]+):\d+:(.*)$/.exec(row);
    return definitionRules(file).flatMap(rule => [...text.matchAll(rule)].map(match => match[1]));
  });
  assert.deepEqual(found.sort(), kept.map(([, name]) => name).sort());
  assert.ok(!found.includes('hidden'));
});
