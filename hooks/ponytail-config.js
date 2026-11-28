#!/usr/bin/env node
// ponytail — shared configuration resolver
//
// Resolution order for default mode:
//   1. PONYTAIL_DEFAULT_MODE environment variable
//   2. Project config file defaultMode field: .ponytail.json in the project
//      (nearest ancestor of the working directory)
//   3. Config file defaultMode field:
//      - $XDG_CONFIG_HOME/ponytail/config.json (any platform, if set)
//      - ~/.config/ponytail/config.json (macOS / Linux fallback)
//      - %APPDATA%\ponytail\config.json (Windows fallback)
//   4. 'full'

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_MODE = 'full';
const VALID_MODES = ['off', 'lite', 'full', 'ultra', 'review'];
const RUNTIME_MODES = ['off', 'lite', 'full', 'ultra'];
const PROJECT_CONFIG_NAME = '.ponytail.json';

function normalizeMode(mode) {
  if (typeof mode !== 'string') return null;
  const normalized = mode.trim().toLowerCase();
  return RUNTIME_MODES.includes(normalized) ? normalized : null;
}

function normalizeConfigMode(mode) {
  if (typeof mode !== 'string') return null;
  const normalized = mode.trim().toLowerCase();
  return VALID_MODES.includes(normalized) ? normalized : null;
}

function normalizePersistedMode(mode) {
  return normalizeMode(mode) || normalizeConfigMode(mode);
}

// The flag holds one mode, with room for whitespace from older writers.
const MAX_MODE_BYTES = 64;

function readModeFlag(file) {
  let fd;
  try {
    const entry = fs.lstatSync(file, { bigint: true });
    if (!entry.isFile() || entry.size > MAX_MODE_BYTES) return null;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > MAX_MODE_BYTES) return null;
    // Windows has no O_NOFOLLOW. A concurrent rename can publish a new regular flag.
    if (!fs.constants.O_NOFOLLOW) {
      const matches = stat => stat.isFile() && stat.dev === opened.dev && stat.ino === opened.ino;
      if (!matches(entry) && !matches(fs.lstatSync(file, { bigint: true }))) return null;
    }
    const bytes = Buffer.alloc(MAX_MODE_BYTES + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (count > MAX_MODE_BYTES || BigInt(count) !== opened.size) return null;
    return normalizePersistedMode(bytes.toString('utf8', 0, count));
  } catch (_) {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeModeFlag(file, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Publish a complete flag by name. A link at the destination is replaced safely.
  const temp = file + '.' + require('crypto').randomBytes(8).toString('hex') + '.tmp';
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, mode); }
    finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch (_) { /* Preserve the write error. */ }
    throw error;
  }
}

// "stop ponytail" / "normal mode" turn ponytail off, but only as a standalone
// command. Matching the phrase anywhere in the message turned it off mid-task
// for ordinary requests like "add a normal mode toggle" — so require the whole
// message to be the command, ignoring case and trailing punctuation.
function isDeactivationCommand(text) {
  const t = String(text || '').trim().toLowerCase().replace(/[.!?\s]+$/, '');
  return t === 'stop ponytail' || t === 'normal mode';
}

// ponytail: only embed the plugin install path in a statusline shell command when
// it's made of ordinary path characters. An allowlist beats escaping every shell's
// metacharacters; a hostile clone path (quotes, &, $, backtick, ;, etc.) falls back
// to manual setup instead. Allows : \ / for normal Windows and POSIX paths. Full
// per-shell escaper only if a real need appears.
function isShellSafe(p) {
  return typeof p === 'string' && /^[A-Za-z0-9 _.\-:/\\~]+$/.test(p);
}

function getConfigDir() {
  if (process.env.XDG_CONFIG_HOME) {
    return path.join(process.env.XDG_CONFIG_HOME, 'ponytail');
  }
  if (process.platform === 'win32') {
    return path.join(
      process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'ponytail'
    );
  }
  return path.join(os.homedir(), '.config', 'ponytail');
}

function getConfigPath() {
  return path.join(getConfigDir(), 'config.json');
}

// Per-project default (#1389): the nearest .ponytail.json above the working
// directory, so a repo can default to `full` while the user config stays `off`.
// Walking up lets hooks that run in a subdirectory find the repo's file.
// shortcut: a .ponytail.json in a home directory applies to every project below
// it; keep the user-wide default in config.json instead.
function getProjectConfigPath(dir = process.cwd()) {
  let current = path.resolve(dir);
  for (;;) {
    const candidate = path.join(current, PROJECT_CONFIG_NAME);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function readProjectConfig() {
  const configPath = getProjectConfigPath();
  if (!configPath) return null;
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    return config && typeof config === 'object' && !Array.isArray(config) ? config : null;
  } catch (_) {
    return null;
  }
}

function getClaudeDir() {
  // ponytail: CLAUDE_CONFIG_DIR overrides ~/.claude, matching Claude Code.
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

function getQoderDir() {
  return process.env.QODER_CONFIG_DIR || path.join(os.homedir(), '.qoder');
}

function getDefaultMode() {
  // 1. Environment variable (highest priority)
  // ponytail: a default must be a runtime level (off/lite/full/ultra); review is
  // a session-only mode, never a valid default (#377). Normalize here so values
  // with whitespace or mixed casing still resolve correctly.
  const envMode = normalizeMode(process.env.PONYTAIL_DEFAULT_MODE);
  if (envMode) {
    return envMode;
  }

  // 2. Project config file
  const projectConfig = readProjectConfig();
  const projectMode = projectConfig && normalizeMode(projectConfig.defaultMode);
  if (projectMode) {
    return projectMode;
  }

  // 3. Config file
  try {
    const configPath = getConfigPath();
    // Strip UTF-8 BOM (common on Windows-saved files) so JSON.parse doesn't choke
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
    const configMode = normalizeMode(config.defaultMode);
    if (configMode) {
      return configMode;
    }
  } catch (e) {
    // Config file doesn't exist or is invalid — fall through
  }

  // 4. Default
  return DEFAULT_MODE;
}

// Silence the pi "Ponytail loaded" startup toast while keeping ponytail active.
// PONYTAIL_QUIET_STARTUP=1 (or any truthy value; 0/false/empty mean "show it")
// takes precedence, else config.quietStartup === true. Mirrors getHideStatus.
function getQuietStartup() {
  const env = process.env.PONYTAIL_QUIET_STARTUP;
  if (env !== undefined) {
    const v = env.trim().toLowerCase();
    return v !== '' && v !== '0' && v !== 'false' && v !== 'no';
  }
  try {
    const config = JSON.parse(fs.readFileSync(getConfigPath(), 'utf8').replace(/^\uFEFF/, ''));
    return config.quietStartup === true;
  } catch (_) {
    return false;
  }
}

// Hide the status-bar indicator while keeping ponytail active (#324).
// PONYTAIL_HIDE_STATUS=1 (or any truthy value; 0/false/empty mean "don't hide")
// takes precedence, else config.hideStatus === true.
function getHideStatus() {
  const env = process.env.PONYTAIL_HIDE_STATUS;
  if (env !== undefined) {
    const v = env.trim().toLowerCase();
    return v !== '' && v !== '0' && v !== 'false' && v !== 'no';
  }
  try {
    const config = JSON.parse(fs.readFileSync(getConfigPath(), 'utf8').replace(/^\uFEFF/, ''));
    return config.hideStatus === true;
  } catch (_) {
    return false;
  }
}

// realpath also detects link loops. For a first save, follow links to the missing leaf.
function configWriteTarget(file) {
  try { return fs.realpathSync.native(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  let link;
  try { link = fs.readlinkSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT' || file.endsWith(path.sep) || file.endsWith('/')) throw error;
    return path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
  }
  // Keep ".." for the OS to resolve after any symlink in the containing path.
  return configWriteTarget(path.isAbsolute(link) ? link : path.dirname(file) + path.sep + link);
}

function stageExistingConfig(source, staged, prior) {
  const { execFileSync } = require('child_process');
  if (process.platform === 'win32') {
    fs.closeSync(fs.openSync(staged, 'wx'));
    // Access rules can be explicit or inherited. Verify the staged descriptor before publication.
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$sections = [Security.AccessControl.AccessControlSections]'Owner,Group,Access'",
      "$stage = $env:PONYTAIL_CONFIG_STAGE",
      "$expected = [IO.File]::GetAccessControl($env:PONYTAIL_CONFIG_SOURCE, $sections).GetSecurityDescriptorSddlForm($sections)",
      "$copy = [IO.File]::GetAccessControl($stage, $sections)",
      "if ($copy.GetSecurityDescriptorSddlForm($sections) -cne $expected) {",
      "  $copy.SetSecurityDescriptorSddlForm($expected, $sections)",
      "  [IO.File]::SetAccessControl($stage, $copy)",
      "  if ([IO.File]::GetAccessControl($stage, $sections).GetSecurityDescriptorSddlForm($sections) -cne $expected) { throw 'Config access rules could not be preserved' }",
      "}",
    ].join('\n');
    const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, PONYTAIL_CONFIG_SOURCE: source, PONYTAIL_CONFIG_STAGE: staged },
      windowsHide: true, stdio: 'pipe',
    });
  } else {
    // cp -p preserves POSIX ACLs. Some systems silently skip an owner or group they cannot set.
    const cp = fs.existsSync('/bin/cp') ? '/bin/cp' : 'cp';
    execFileSync(cp, ['-p', source, staged], { stdio: 'pipe' });
    const copy = fs.statSync(staged);
    if (copy.uid !== prior.uid || copy.gid !== prior.gid || copy.mode !== prior.mode) {
      throw new Error('Cannot preserve config file ownership or permissions');
    }
  }
}

function replaceableConfigStat(file) {
  let stat;
  try { stat = fs.statSync(file); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (stat.isFile() && stat.nlink > 1) {
    const error = new Error('Cannot save the default mode because config.json has multiple hard links. Replacing it would separate the linked names.');
    error.code = 'PONYTAIL_CONFIG_HARDLINK';
    throw error;
  }
  return stat;
}

function writeDefaultMode(mode) {
  // ponytail: only a runtime level can be a default; review is session-only (#377).
  const normalized = normalizeMode(mode);
  if (!normalized) return null;

  const configPath = getConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const targetPath = configWriteTarget(configPath);
  const existing = replaceableConfigStat(targetPath);
  let config = {};
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(targetPath));
    config = JSON.parse(text);
  } catch (error) {
    // A JSON parser error can quote private config values in a hook message.
    if (error instanceof SyntaxError || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') config = null;
    else if (error.code !== 'ENOENT') throw error;
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    const error = new Error('config.json must contain a valid JSON object encoded in UTF-8. Correct the file and try again.');
    error.code = 'PONYTAIL_CONFIG_INVALID';
    throw error;
  }
  config.defaultMode = normalized;
  if (existing) fs.accessSync(targetPath, fs.constants.W_OK);
  // Write beside the target so a partial write or failed rename cannot truncate it.
  const temporaryDir = fs.mkdtempSync(path.join(path.dirname(targetPath), '.ponytail-config-'));
  const temporaryFile = path.join(temporaryDir, 'config.json');
  try {
    if (existing) stageExistingConfig(targetPath, temporaryFile, existing);
    fs.writeFileSync(temporaryFile, JSON.stringify(config, null, 2), { encoding: 'utf8', flag: existing ? 'w' : 'wx' });
    // Another process may have added a link while the replacement was being prepared.
    replaceableConfigStat(targetPath);
    fs.renameSync(temporaryFile, targetPath);
  } catch (error) {
    try { fs.unlinkSync(temporaryFile); } catch (_) { /* Preserve the save error. */ }
    throw error;
  } finally {
    // A failed cleanup after rename must not turn a committed save into a reported failure.
    try { fs.rmdirSync(temporaryDir); } catch (_) { /* An empty stage may remain. */ }
  }
  return normalized;
}

// `/ponytail project <mode>`: write the level into the repo's .ponytail.json so
// every session in this project starts there. An existing file is merged; one
// we cannot read is left alone rather than clobbered with a partial config.
function writeProjectDefaultMode(mode) {
  const normalized = normalizeMode(mode);
  if (!normalized) return null;

  const configPath = getProjectConfigPath() || path.join(process.cwd(), PROJECT_CONFIG_NAME);
  let config = {};
  if (fs.existsSync(configPath)) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
    } catch (_) {
      return null;
    }
  }
  config.defaultMode = normalized;
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  return normalized;
}

module.exports = {
  DEFAULT_MODE,
  VALID_MODES,
  RUNTIME_MODES,
  getDefaultMode,
  getConfigDir,
  getConfigPath,
  getProjectConfigPath,
  getClaudeDir,
  getQoderDir,
  getHideStatus,
  getQuietStartup,
  isShellSafe,
  normalizeMode,
  normalizeConfigMode,
  normalizePersistedMode,
  readModeFlag,
  writeModeFlag,
  isDeactivationCommand,
  writeDefaultMode,
  writeProjectDefaultMode,
};
