const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');

test('a single-quoted stale statusLine path is reported as broken', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-statusline-quote-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const config = path.join(dir, 'claude');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  const stale = path.join(dir, 'cache', 'ponytail', '4.0.0', 'hooks', 'ponytail-statusline.sh');
  fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({
    statusLine: { type: 'command', command: `bash '${stale}'` },
  }));

  const result = spawnSync(process.execPath, [path.join(root, 'hooks', 'ponytail-activate.js')], {
    input: '',
    encoding: 'utf8',
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config, PONYTAIL_DEFAULT_MODE: 'lite' },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /STATUSLINE BROKEN/);
  assert.ok(result.stdout.includes(stale));
});
