// The board follows the OS theme on first run; a saved choice still wins (#1570).
const test = require('node:test');
const assert = require('node:assert/strict');

test('the board starts from the system theme, not dark', async () => {
  const { initialTheme, nextTheme } = await import('../hooks/band/theme.mjs');
  assert.equal(initialTheme('dark'), 'dark');
  assert.equal(initialTheme('light'), 'light');
  assert.equal(initialTheme('system'), 'system');
  assert.equal(initialTheme(undefined), 'system', 'a first visit follows the OS, so light-mode users get light');
  assert.equal(initialTheme('bogus'), 'system');

  assert.equal(nextTheme('dark'), 'light');
  assert.equal(nextTheme('light'), 'system');
  assert.equal(nextTheme('system'), 'dark');
});
