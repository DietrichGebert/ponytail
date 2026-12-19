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
  const skipped = ['saved.html', 'bundle.min.js', 'node_modules/lib/index.js', 'pkg/vendor/lib.ts', 'pkg/vendors/lib.ts', 'dist/bundle.ts'];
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
