// Where the band keeps its ledgers, board and thread index. Not the config folder:
// that one belongs to the user, and is often versioned with their dotfiles (#1457).
// PONYTAIL_BAND_DIR, then XDG_STATE_HOME, then the platform's own state folder.
// The same precedence is mirrored in hooks/band/register.tsx, which can only ask the
// engine for each variable (`$.env.get`), and kept in sync by tests/band-dir.test.js.

const fs = require('fs');
const path = require('path');

function join(platform, ...parts) {
  return platform === 'win32' ? path.win32.join(...parts) : path.posix.join(...parts);
}

function resolveBandDir(env = process.env, platform = process.platform, home = require('os').homedir()) {
  if (env.PONYTAIL_BAND_DIR) return env.PONYTAIL_BAND_DIR;
  if (env.XDG_STATE_HOME) return join(platform, env.XDG_STATE_HOME, 'ponytail', 'band');
  if (platform === 'win32') return join(platform, env.LOCALAPPDATA || join(platform, home, 'AppData', 'Local'), 'ponytail', 'band');
  if (platform === 'darwin') return join(platform, home, 'Library', 'Application Support', 'Ponytail', 'band');
  return join(platform, home, '.local', 'state', 'ponytail', 'band');
}

// What every version before #1457 wrote, and this one still reads once.
function legacyBandDir(env = process.env, platform = process.platform, home = require('os').homedir()) {
  return join(platform, env.XDG_CONFIG_HOME || join(platform, home, '.config'), 'ponytail', 'band');
}

// One-way, one-time copy: old files stay where they are, and a file already in the
// new folder (a newer ledger) is never overwritten.
function migrateBandDir(from, to) {
  const copied = [];
  if (!from || !to || from === to) return copied;
  let entries;
  try {
    entries = fs.readdirSync(from, { withFileTypes: true });
  } catch (e) {
    return copied;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const target = path.join(to, entry.name);
    if (fs.existsSync(target)) continue;
    try {
      fs.mkdirSync(to, { recursive: true });
      fs.copyFileSync(path.join(from, entry.name), target);
      copied.push(entry.name);
    } catch (e) { /* best effort: the old file is still there */ }
  }
  return copied;
}

module.exports = { migrateBandDir, legacyBandDir, resolveBandDir };
