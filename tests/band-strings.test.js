// The band's own chrome lives in one string table per locale, so a translation
// is a data change and a missing one falls back to English instead of a blank.
const test = require('node:test');
const assert = require('node:assert/strict');

// .mjs, like the band's other helper modules; a dynamic import works from this CJS test.
const strings = () => import('../hooks/band/strings.mjs');

test('English is the default and an unknown locale falls back to it', async () => {
  const { DEFAULT_LOCALE, normalizeLocale, t } = await strings();
  assert.equal(DEFAULT_LOCALE, 'en');
  assert.equal(normalizeLocale(undefined), 'en');
  assert.equal(normalizeLocale('xx-YY'), 'en');
  assert.equal(t('xx-YY', 'review'), 'Review');
});

test('a locale matches case-insensitively, with or without a region', async () => {
  const { normalizeLocale } = await strings();
  assert.equal(normalizeLocale('ZH_cn'), 'zh-cn');
  assert.equal(normalizeLocale('zh'), 'zh-cn');
  assert.equal(normalizeLocale('en-US'), 'en');
});

test('every shipped locale translates every English key', async () => {
  const { LOCALES, TABLES } = await strings();
  const keys = Object.keys(TABLES.en).sort();
  for (const locale of LOCALES) {
    assert.deepEqual(Object.keys(TABLES[locale]).sort(), keys, `${locale} misses keys`);
    for (const key of keys) assert.ok(TABLES[locale][key].trim(), `${locale}.${key} is empty`);
  }
});

test('placeholders are filled, and a missing value stays visible', async () => {
  const { t } = await strings();
  assert.equal(t('en', 'callersOpen', { count: 2 }), '⚠ 2 callers open');
  assert.equal(t('zh-cn', 'turnMany', { count: 3 }), '3 轮');
  assert.equal(t('en', 'copyFailed', { reason: 'denied' }), 'Copy failed: denied');
  assert.equal(t('en', 'copyFailed', {}), 'Copy failed: ${reason}');
  assert.equal(t('en', 'noSuchKey'), 'noSuchKey');
});
