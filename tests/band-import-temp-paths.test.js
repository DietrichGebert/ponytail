const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('history import keeps projects beside the temporary directory and skips its descendants', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-import-paths-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // These cwd values are transcript metadata, not files we create. Keep them
  // outside the host's /tmp so that its separate exclusion cannot mask this test.
  const temporary = path.join(path.parse(dir).root, 'ponytail-import-fixture', 'temporary');
  const claude = path.join(dir, 'claude');
  const config = path.join(dir, 'config');
  for (const [id, cwd] of [
    ['persistent', path.join(temporary + '-projects', 'shop')],
    ['child', path.join(temporary, 'scratch')],
    ['root', temporary],
    // Imported histories may contain POSIX cwd values on a Windows host.
    ['posix-tmp', '/tmp/ponytail-import-fixture'],
    ['posix-private-tmp', '/private/tmp/ponytail-import-fixture'],
    ['posix-var-folders', '/var/folders/ponytail-import-fixture'],
    ['posix-private-var-folders', '/private/var/folders/ponytail-import-fixture'],
  ]) {
    const project = path.join(claude, 'projects', id);
    fs.mkdirSync(project, { recursive: true });
    const records = [
      { type: 'user', timestamp: '2026-10-01T10:00:00Z', cwd, origin: { kind: 'human' }, message: { content: 'Fix totals' } },
      { type: 'assistant', timestamp: '2026-10-01T10:00:05Z', cwd, message: {
        id: 'reply-' + id, model: 'claude-opus-5-5', usage: { input_tokens: 1000, output_tokens: 10 },
      } },
    ];
    fs.writeFileSync(path.join(project, id + '.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  }
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'hooks', 'ponytail-band-import.js')], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary, CLAUDE_CONFIG_DIR: claude, XDG_CONFIG_HOME: config },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 past sessions found, 1 new rows/);
  const ledger = path.join(config, 'ponytail', 'band');
  assert.deepEqual(fs.readdirSync(ledger).filter(name => name.endsWith('.csv')), ['shop.csv']);
  assert.match(fs.readFileSync(path.join(ledger, 'shop.csv'), 'utf8'), /persistent-/);
});
