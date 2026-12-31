const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { getConfigPath, writeDefaultMode } = require('../hooks/ponytail-config');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ponytail-config-write-')));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = root;
  t.after(() => {
    t.mock.restoreAll();
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const file = getConfigPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return { root, file };
}

test('a partial default-mode write leaves the original config intact and retryable', (t) => {
  const { root, file } = fixture(t);
  const original = '{"defaultMode":"lite","customSetting":42,"hideStatus":true}\n';
  fs.writeFileSync(file, original, { mode: 0o600 });
  const write = fs.writeFileSync;
  const failure = Object.assign(new Error('disk filled during config write'), { code: 'ENOSPC' });
  t.mock.method(fs, 'writeFileSync', (target, content, options) => {
    if (typeof target === 'string' && target.startsWith(root + path.sep)) {
      write(target, content.slice(0, 7), options);
      throw failure;
    }
    return write(target, content, options);
  });
  assert.throws(() => writeDefaultMode('ultra'), (error) => error === failure);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['config.json']);
  t.mock.restoreAll();
  assert.equal(writeDefaultMode('ultra'), 'ultra');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
    defaultMode: 'ultra', customSetting: 42, hideStatus: true,
  });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('a failed config replacement leaves the old contents and no temporary files', (t) => {
  const { file } = fixture(t);
  const original = '{"defaultMode":"lite","quietStartup":true}\n';
  fs.writeFileSync(file, original);
  const failure = Object.assign(new Error('replacement refused'), { code: 'EACCES' });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === file) throw failure;
    return rename(source, target);
  });
  assert.throws(() => writeDefaultMode('full'), (error) => error === failure);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['config.json']);
});

test('a failed first config write does not publish a partial file', (t) => {
  const { root, file } = fixture(t);
  const write = fs.writeFileSync;
  const failure = Object.assign(new Error('disk filled during first write'), { code: 'ENOSPC' });
  t.mock.method(fs, 'writeFileSync', (target, content, options) => {
    if (typeof target === 'string' && target.startsWith(root + path.sep)) {
      write(target, content.slice(0, 7), options);
      throw failure;
    }
    return write(target, content, options);
  });
  assert.throws(() => writeDefaultMode('lite'), (error) => error === failure);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
  t.mock.restoreAll();
  assert.equal(writeDefaultMode(' LITE '), 'lite');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { defaultMode: 'lite' });
});

test('updating a symlinked config preserves the link and private target permissions', {
  skip: process.platform === 'win32' ? 'creating file symlinks requires additional Windows privileges' : false,
}, (t) => {
  const { root, file } = fixture(t);
  const target = path.join(root, 'managed-config.json');
  fs.writeFileSync(target, '{"defaultMode":"lite","managedSetting":42}', { mode: 0o600 });
  fs.symlinkSync(path.relative(path.dirname(file), target), file);
  const link = fs.readlinkSync(file);
  assert.equal(writeDefaultMode('ultra'), 'ultra');
  assert.equal(fs.readlinkSync(file), link);
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), {
    defaultMode: 'ultra', managedSetting: 42,
  });
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(root).sort(), ['managed-config.json', 'ponytail']);
});

test('first save follows relative links to a missing configuration file', {
  skip: process.platform === 'win32',
}, (t) => {
  const { root, file } = fixture(t);
  const target = path.join(root, 'managed.json');
  fs.symlinkSync('alias.json', file);
  fs.symlinkSync('../managed.json', path.join(path.dirname(file), 'alias.json'));
  assert.equal(writeDefaultMode('lite'), 'lite');
  assert.equal(fs.readlinkSync(file), 'alias.json');
  assert.equal(fs.readlinkSync(path.join(path.dirname(file), 'alias.json')), '../managed.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), { defaultMode: 'lite' });
});

test('a symlink ending in a separator cannot publish a regular file', {
  skip: process.platform === 'win32',
}, (t) => {
  const { root, file } = fixture(t);
  fs.symlinkSync('../missing.json/', file);
  assert.throws(() => writeDefaultMode('lite'), { code: 'ENOENT' });
  assert.equal(fs.readlinkSync(file), '../missing.json/');
  assert.equal(fs.existsSync(path.join(root, 'missing.json')), false);
});

test('a default-mode save refuses hard links and keeps both names intact', (t) => {
  const { root, file } = fixture(t);
  const original = '{"defaultMode":"lite","customSetting":42}\n';
  fs.writeFileSync(file, original);
  const alias = path.join(root, 'managed.json');
  fs.linkSync(file, alias);
  assert.throws(() => writeDefaultMode('ultra'), /config\.json has multiple hard links/i);
  for (const name of [file, alias]) {
    assert.equal(fs.readFileSync(name, 'utf8'), original);
    assert.equal(fs.statSync(name).nlink, 2);
  }
  fs.unlinkSync(alias);
  assert.equal(writeDefaultMode('ultra'), 'ultra');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { defaultMode: 'ultra', customSetting: 42 });
});

test('a hard link added while staging also prevents publication', (t) => {
  const { root, file } = fixture(t);
  const original = '{"defaultMode":"lite"}';
  const alias = path.join(root, 'managed.json');
  fs.writeFileSync(file, original);
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (...args) => {
    write(...args);
    fs.linkSync(file, alias);
  });
  assert.throws(() => writeDefaultMode('ultra'), { code: 'PONYTAIL_CONFIG_HARDLINK' });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(fs.statSync(alias).nlink, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['config.json']);
});

test('a cleanup error does not change the result of a committed or failed save', (t) => {
  const { file } = fixture(t);
  t.mock.method(fs, 'rmdirSync', () => { throw Object.assign(new Error('busy stage'), { code: 'EBUSY' }); });
  assert.equal(writeDefaultMode('lite'), 'lite');
  const failure = new Error('could not write stage');
  t.mock.method(fs, 'writeFileSync', () => { throw failure; });
  assert.throws(() => writeDefaultMode('full'), (error) => error === failure);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { defaultMode: 'lite' });
});

test('macOS config keeps its explicit ACL and group on replacement', {
  skip: process.platform !== 'darwin',
}, (t) => {
  const { file } = fixture(t);
  fs.writeFileSync(file, '{}', { mode: 0o640 });
  const stat = fs.statSync(file);
  const group = process.getgroups().find(gid => gid !== stat.gid);
  if (group !== undefined) fs.chownSync(file, stat.uid, group);
  const { execFileSync } = require('node:child_process');
  execFileSync('/bin/chmod', ['+a', 'everyone deny execute', file]);
  const acl = () => execFileSync('/bin/ls', ['-le', file], { encoding: 'utf8' }).split('\n').slice(1).join('\n');
  const before = acl();
  assert.match(before, /deny execute/);
  assert.equal(writeDefaultMode('ultra'), 'ultra');
  assert.equal(acl(), before);
  assert.equal(fs.statSync(file).gid, group === undefined ? stat.gid : group);
});

test('a Windows config keeps its protected access rules on replacement', {
  skip: process.platform !== 'win32',
}, (t) => {
  const { file } = fixture(t);
  fs.writeFileSync(file, '{}');
  const { execFileSync } = require('node:child_process');
  execFileSync('icacls.exe', [file, '/inheritance:d']);
  const powershell = (command) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$ErrorActionPreference = 'Stop'; $s = [Security.AccessControl.AccessControlSections]'Owner,Group,Access'; $acl = [IO.File]::GetAccessControl($env:PONYTAIL_TEST_CONFIG, $s); ${command}`], {
    env: { ...process.env, PONYTAIL_TEST_CONFIG: file }, encoding: 'utf8',
  }).trim();
  // .NET reorders rules whose account IDs are this far apart each time it copies them.
  powershell(`foreach ($id in 1, 2000000000, 4000000000) {
    $sid = [Security.Principal.SecurityIdentifier]"S-1-5-21-$id-1-1-1001"
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'Read', 'Allow')))
  }
  [IO.File]::SetAccessControl($env:PONYTAIL_TEST_CONFIG, $acl)`);
  const descriptor = () => powershell('$acl.GetSecurityDescriptorSddlForm($s)').split(/(?=\()/).sort();
  const before = descriptor();
  assert.match(before.join(''), /D:P/);
  assert.match(before.join(''), /S-1-5-21-4000000000-1-1-1001/);
  assert.equal(writeDefaultMode('lite'), 'lite');
  assert.deepEqual(descriptor(), before);
});

for (const code of ['EACCES', 'EIO', 'EMFILE']) {
  test(`a ${code} config read failure leaves saved settings intact`, (t) => {
    const { file } = fixture(t);
    const original = '{"defaultMode":"lite","quietStartup":true,"customSetting":42}\n';
    fs.writeFileSync(file, original);
    const read = fs.readFileSync;
    const failure = Object.assign(new Error('config could not be read'), { code });
    t.mock.method(fs, 'readFileSync', (target, ...args) => {
      if (target === file) throw failure;
      return read(target, ...args);
    });
    assert.throws(() => writeDefaultMode('ultra'), (error) => error === failure);
    assert.equal(read(file, 'utf8'), original);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['config.json']);
    t.mock.restoreAll();
    assert.equal(writeDefaultMode('ultra'), 'ultra');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {
      defaultMode: 'ultra', quietStartup: true, customSetting: 42,
    });
  });
}

test('a writable but unreadable config is not replaced', {
  skip: process.platform === 'win32' || process.getuid?.() === 0
    ? 'POSIX read permissions require an unprivileged process'
    : false,
}, (t) => {
  const { file } = fixture(t);
  const original = '{"defaultMode":"lite","hideStatus":true}\n';
  fs.writeFileSync(file, original, { mode: 0o200 });
  fs.accessSync(file, fs.constants.W_OK);
  try {
    assert.throws(() => writeDefaultMode('ultra'), { code: 'EACCES' });
  } finally {
    fs.chmodSync(file, 0o600);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['config.json']);
});

test('invalid config contents survive a default-mode save', (t) => {
  const { file } = fixture(t);
  const invalidUtf8 = Buffer.from('{"name":"café"}', 'latin1');
  for (const content of [Buffer.from('{invalid'), Buffer.from('null'), Buffer.from('[]'), invalidUtf8]) {
    fs.writeFileSync(file, content);
    assert.throws(() => writeDefaultMode('full'), { code: 'PONYTAIL_CONFIG_INVALID' });
    assert.deepEqual(fs.readFileSync(file), content);
  }
});
