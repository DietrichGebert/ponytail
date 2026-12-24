const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildMap } = require('../hooks/ponytail-map');

const SOURCE = `pub const fn max_len() -> usize { 8 }
pub unsafe fn read_raw() {}
pub const unsafe fn from_raw() {}
pub async unsafe fn poll_raw() {}
pub extern "C" fn on_event() {}
pub unsafe extern "C" fn on_signal() {}
pub unsafe trait Zeroable {}
pub fn plain() {}
pub const LIMIT: usize = 8;
const fn local_const() {}
unsafe fn local_unsafe() {}
extern "C" fn local_extern() {}
`;

function project(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-rust-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The map lists three names per file, so give each declaration its own file.
  SOURCE.trimEnd().split('\n').forEach((line, i) => {
    fs.mkdirSync(path.join(dir, `m${i}`));
    fs.writeFileSync(path.join(dir, `m${i}`, 'mod.rs'), line + '\n');
  });
  return dir;
}

test('the codebase map lists public Rust items with const, unsafe and extern qualifiers', t => {
  const names = buildMap(project(t)).split('\n').slice(1).map(line => line.split(': ')[1]);
  assert.deepEqual(names.sort(), ['Zeroable', 'from_raw', 'max_len', 'on_event', 'on_signal', 'plain', 'poll_raw', 'read_raw']);
});

test('the band finds Rust functions with const, unsafe and extern qualifiers', async t => {
  const { GREP_DEFS, DEF_PATHS, definitionRules } = await import('../hooks/band/definition-search.mjs');
  const dir = project(t);
  // The grep must not start returning every JS constant.
  fs.writeFileSync(path.join(dir, 'a.js'), 'const total = 1\nconst fn = () => 1\n');
  const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git(['init', '-q']);
  const lines = git(['grep', '-I', '--untracked', '-hE', GREP_DEFS, '--', ...DEF_PATHS]);
  assert.ok(!lines.includes('total'), lines);
  // A constant named fn may pass the grep, but the JS rules drop it.
  assert.ok(definitionRules('a.js').every(re => ![...lines.matchAll(re)].length), lines);
  const found = definitionRules('mod.rs').flatMap(re => [...lines.matchAll(re)].map(m => m[1]));
  assert.deepEqual(found.sort(), ['from_raw', 'local_const', 'local_extern', 'local_unsafe', 'max_len', 'on_event', 'on_signal', 'plain', 'poll_raw', 'read_raw']);
});
