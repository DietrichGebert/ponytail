const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildMap } = require('../hooks/ponytail-map');

test('map lists R functions and classes from .R files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-r-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'R'));
  fs.writeFileSync(path.join(dir, 'R', 'analysis.R'),
    'summarize <- function(x) mean(x)\nplot.model = function(x) x\nsetClass("Model", representation(x = "numeric"))\n');
  const map = buildMap(dir);
  assert.match(map, /^R\/: .*\bsummarize\b/m);
  assert.match(map, /^R\/: .*\bplot\.model\b/m);
  assert.match(map, /^R\/: .*\bModel\b/m);
});

test('definition search knows R files', async () => {
  const { definitionRules, DEF_PATHS } = await import('../hooks/band/definition-search.mjs');
  assert.ok(DEF_PATHS.includes(':(glob)**/*.r'), 'R source files are searched');
  assert.ok(DEF_PATHS.includes(':(glob)**/*.R'), 'uppercase R source files are searched');
  const [fn] = definitionRules('analysis.R');
  assert.ok(fn, 'R has definition rules');
  const names = [...'summarize <- function(x) mean(x)\n'.matchAll(fn)].map((m) => m[1]);
  assert.deepEqual(names, ['summarize']);
  const [, cls] = definitionRules('analysis.R');
  assert.deepEqual([...'setClass("Model", representation(x = "numeric"))\n'.matchAll(cls)].map((m) => m[1]), ['Model']);
});
