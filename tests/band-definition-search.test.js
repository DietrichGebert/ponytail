const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('the startup grep keeps source definitions and skips HTML, bundles and vendor code', async (t) => {
  const { GREP_DEFS, DEF_PATHS, DEF_PATH_ENV } = await import('../hooks/band/definition-search.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-band-search-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (args, env = {}) => execFileSync('git', ['-c', 'core.excludesFile=' + os.devNull, ...args], {
    cwd: dir, encoding: 'utf8', env: { ...process.env, ...env },
  });
  git(['init', '-q']);

  const source = ['src/pricing.min.limit.ts', 'widget.mtsx', 'src/nested.min.js/utils.ts', 'cart.py', 'Vendor/tax.ts'];
  const skipped = ['saved.html', 'bundle.min.js', 'node_modules/lib/index.js', 'pkg/vendor/lib.ts', 'dist/bundle.ts'];
  for (const [i, file] of [...source, ...skipped].entries()) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), file.endsWith('.py') ? 'def cart_total():\n' : `export const sample${i} = 1\n`);
  }
  git(['add', '-f', 'src/pricing.min.limit.ts', 'bundle.min.js']);
  const search = ['grep', '-I', '--untracked', '-nE', GREP_DEFS];
  for (const inherited of [{}, { GIT_LITERAL_PATHSPECS: '1' }, { GIT_ICASE_PATHSPECS: '1' }]) {
    const before = git(search, inherited).trimEnd().split('\n');
    const expected = before.filter(row => source.includes(row.split(':')[0]));
    assert.equal(expected.length, source.length);
    const after = git([...search, '--', ...DEF_PATHS], { ...inherited, ...DEF_PATH_ENV });
    assert.deepEqual(after.trimEnd().split('\n'), expected);
  }
});

test('caller search and call patterns match JS $ and Ruby ?/! symbols literally', async (t) => {
  const { CALL_NAME, callerGrepArgs, callPattern, definitionRules } = await import('../hooks/band/definition-search.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-band-callers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', ['-c', 'core.excludesFile=' + os.devNull, ...args], {
    cwd: dir, encoding: 'utf8',
  });
  git(['init', '-q']);

  fs.writeFileSync(path.join(dir, 'app.js'), [
    'const a = foo$(1)',
    'const b = obj.foo$(2)',
    'const c = bar_foo$(3)',
    'const d = foo$bar(4)',
    'const e = $fetch(url)',
    'const f = x$fetch(url)',
    'const g = $(1)',
    'const h = $$(1)',
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'app.rb'), [
    'puts valid?(x)',
    'puts user.valid?(x)',
    'puts valid(x)',
    'puts vali(x)',
    'puts invalid?(x)',
    'puts save!(y)',
    'puts resave!(y)',
  ].join('\n') + '\n');

  const grepLines = (name) => git(callerGrepArgs(name).slice(1)).trimEnd().split('\n');
  const callLines = (name) => {
    const re = callPattern(name);
    return grepLines(name).filter(row => re.test(row.replace(/^.+?:\d+:/, '')));
  };

  assert.deepEqual(callLines('foo$'), ['app.js:1:const a = foo$(1)', 'app.js:2:const b = obj.foo$(2)']);
  assert.deepEqual(callLines('$fetch'), ['app.js:5:const e = $fetch(url)']);
  assert.deepEqual(callLines('$'), ['app.js:7:const g = $(1)']);
  assert.deepEqual(callLines('valid?'), ['app.rb:1:puts valid?(x)', 'app.rb:2:puts user.valid?(x)']);
  assert.deepEqual(callLines('save!'), ['app.rb:6:puts save!(y)']);

  // Every symbol shape definitionRules extracts is matched by CALL_NAME too.
  const defs = (file, text) => definitionRules(file).flatMap(re => [...text.matchAll(re)].map(m => m[1]));
  assert.deepEqual(defs('a.js', 'export function foo$() {}\nfunction $fetch() {}'), ['foo$', '$fetch']);
  assert.deepEqual(defs('a.rb', 'def valid?(x)\nend\ndef save!(y)\nend'), ['valid?', 'save!']);
  const called = (text) => [...text.matchAll(CALL_NAME)].map(m => m[1]);
  assert.deepEqual(called('foo$(1); $fetch(url); valid?(x); save!(y)'), ['foo$', '$fetch', 'valid?', 'save!']);
});
