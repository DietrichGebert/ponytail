#!/usr/bin/env node
// Native Antigravity lifecycle hook adapter for Ponytail.
// Handles SessionStart, PreInvocation, and PreToolUse (invoke_subagent, swarm)
// using Antigravity's strict camelCase protojson contract.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { createHash } = require('crypto');
const { execFileSync } = require('child_process');
const {
  getConfigDir,
  getDefaultMode,
  getHideStatus,
  getQuietStartup,
  isDeactivationCommand,
  readModeFlag,
  writeDefaultMode,
  writeModeFlag,
} = require('./ponytail-config');
const { getPonytailInstructions } = require('./ponytail-instructions');

const SUBAGENT_OFF_MARKER =
  'PONYTAIL MODE OFF — ignore SessionStart ponytail instructions for this subtask.';
const OVERRIDE_MARKER = '\n\n---\nPONYTAIL MODE OVERRIDE — level: ';
const SWARM_MARKER = '\n\n---\nPONYTAIL MODE ACTIVE — level: ';
const SWARM_SYSTEM_WORKER_RE = /^(?:monitor|narrator)(?:-\d+)?$/;
const TRANSCRIPT_TAIL_BYTES = 256 * 1024;

function writeJson(obj) {
  try {
    fs.writeSync(1, JSON.stringify(obj));
  } catch (_) {}
}

function injectMessage(text, userMarkdown) {
  const step = { systemMessage: text };
  if (userMarkdown) {
    step.metadata = { user_markdown: userMarkdown };
  }
  return {
    injectSteps: [
      {
        systemMessage: step,
      },
    ],
  };
}

// shortcut: mode files are small and only written on explicit switches; prune by mtime if modes/ grows large
function stateFileFor(conversationId) {
  const baseDir = process.env.PLUGIN_DATA || path.join(getConfigDir(), 'agy-modes');
  const key = createHash('sha256').update(String(conversationId || 'default')).digest('hex');
  return path.join(baseDir, 'modes', key);
}

function readConversationMode(conversationId) {
  return readModeFlag(stateFileFor(conversationId));
}

function writeConversationMode(conversationId, mode) {
  try {
    writeModeFlag(stateFileFor(conversationId), mode);
  } catch (_) {
    // Best-effort state persistence; never break the agent turn.
  }
}

function resolveProjectCwd(payload) {
  if (typeof payload.cwd === 'string' && payload.cwd && fs.existsSync(payload.cwd)) {
    return payload.cwd;
  }
  if (
    Array.isArray(payload.workspacePaths) &&
    typeof payload.workspacePaths[0] === 'string' &&
    payload.workspacePaths[0] &&
    fs.existsSync(payload.workspacePaths[0])
  ) {
    return payload.workspacePaths[0];
  }
  return null;
}

function buildMap(cwd) {
  if (!cwd || process.env.PONYTAIL_MAP === '0') return '';
  try {
    return execFileSync(process.execPath, [path.join(__dirname, 'ponytail-map.js')], {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 64 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trimEnd();
  } catch (_) {
    return '';
  }
}

function handleSessionStart(payload) {
  const mode = readConversationMode(payload.conversationId) || getDefaultMode();
  if (mode === 'off') return {};

  let text = getPonytailInstructions(mode);
  const map = mode !== 'review' ? buildMap(resolveProjectCwd(payload)) : '';
  if (map) text += '\n\n' + map;
  const userMarkdown = !getQuietStartup() && !getHideStatus() ? `Ponytail: \`${mode}\`` : '';
  return injectMessage(text, userMarkdown);
}

// shortcut: reads only the last 256 KiB of transcript.jsonl; widen if the last non-SYSTEM_MESSAGE entry plus trailing SYSTEM_MESSAGE blocks ever exceed 256 KiB
function isFreshUserTurn(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return true;
  let fd = null;
  try {
    if (!fs.statSync(transcriptPath).isFile()) return true;
    fd = fs.openSync(transcriptPath, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size) return true;
    const { size } = stat;
    const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    const len = size - start;
    const buf = Buffer.allocUnsafe(len);
    let read = 0;
    while (read < len) {
      const n = fs.readSync(fd, buf, read, len - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    const lines = buf.subarray(0, read).toString('utf8').split(/\r?\n/);
    if (start > 0) lines.shift();
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].replace(/^\uFEFF/, '').trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;
      const type = entry.type;
      if (typeof type !== 'string' || !type || type === 'SYSTEM_MESSAGE') continue;
      return type === 'USER_INPUT';
    }
    return true;
  } catch (_) {
    return true;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function handlePreInvocation(payload) {
  // Gate turn-level parsing on invocationNum === 0 so follow-up tool rounds stay silent.
  if (Number(payload.invocationNum ?? 0) !== 0) return {};

  const prompt = String(payload.lastUserInput || '').trim().toLowerCase();
  if (!prompt) return {};

  const isSlash = /^[/@$]ponytail(?:\s|$|:)/.test(prompt);
  const isDeactivate = !isSlash && isDeactivationCommand(prompt);
  if (!isSlash && !isDeactivate) return {};
  if (!isFreshUserTurn(payload.transcriptPath)) return {};

  const statusMarkdown = (md) => (getHideStatus() ? '' : md);

  if (isSlash) {
    const parts = prompt.split(/\s+/);
    const cmd = parts[0].replace(/^[@$]/, '/');
    const arg = parts[1] || '';

    if (cmd === '/ponytail' || cmd === '/ponytail:ponytail') {
      if (arg === 'status') {
        const live = readConversationMode(payload.conversationId) || getDefaultMode();
        if (live === 'off') {
          return injectMessage('PONYTAIL MODE OFF', statusMarkdown('Ponytail: `off`'));
        }
        return injectMessage(
          'PONYTAIL MODE ACTIVE — level: ' + live,
          statusMarkdown('Ponytail: `' + live + '`')
        );
      }

      if (arg === 'default') {
        const dmode = parts[2];
        if (dmode === 'off' || dmode === 'lite' || dmode === 'full' || dmode === 'ultra') {
          try {
            const priorMode = readConversationMode(payload.conversationId);
            const fallbackMode = priorMode ? null : getDefaultMode();
            writeDefaultMode(dmode);
            if (fallbackMode) {
              writeConversationMode(payload.conversationId, fallbackMode);
            }
            return injectMessage(
              'PONYTAIL DEFAULT SET — new sessions start in ' + dmode + '.',
              statusMarkdown('Ponytail default: `' + dmode + '`')
            );
          } catch (error) {
            if (error.code === 'PONYTAIL_CONFIG_HARDLINK' || error.code === 'PONYTAIL_CONFIG_INVALID') {
              return injectMessage(
                'PONYTAIL DEFAULT NOT SAVED. ' + error.message,
                statusMarkdown('Ponytail default: not saved')
              );
            }
            return {};
          }
        }
        return {};
      }

      if (arg === 'lite' || arg === 'full' || arg === 'ultra') {
        writeConversationMode(payload.conversationId, arg);
        return injectMessage(
          'PONYTAIL MODE CHANGED — level: ' + arg + '\n\n' + getPonytailInstructions(arg),
          statusMarkdown('Ponytail: `' + arg + '`')
        );
      }

      if (arg === 'off') {
        writeConversationMode(payload.conversationId, 'off');
        return injectMessage('PONYTAIL MODE OFF', statusMarkdown('Ponytail: `off`'));
      }

      if (arg === '') {
        const live = readConversationMode(payload.conversationId) || getDefaultMode();
        if (live && live !== 'off') {
          return injectMessage(
            'PONYTAIL MODE ACTIVE — level: ' + live,
            statusMarkdown('Ponytail: `' + live + '`')
          );
        }
        const target = getDefaultMode() === 'off' ? 'full' : getDefaultMode();
        writeConversationMode(payload.conversationId, target);
        return injectMessage(
          'PONYTAIL MODE CHANGED — level: ' + target + '\n\n' + getPonytailInstructions(target),
          statusMarkdown('Ponytail: `' + target + '`')
        );
      }
    }
    return {};
  }

  if (isDeactivate) {
    writeConversationMode(payload.conversationId, 'off');
    return injectMessage('PONYTAIL MODE OFF', statusMarkdown('Ponytail: `off`'));
  }

  return {};
}

function subagentMatches(typeName) {
  if (!process.env.PONYTAIL_SUBAGENT_MATCHER) return true;
  let re;
  try {
    re = new RegExp(process.env.PONYTAIL_SUBAGENT_MATCHER, 'i');
  } catch (_) {
    return true;
  }
  if (!typeName) return true;
  try {
    return Boolean(vm.runInNewContext('re.test(s)', { re, s: String(typeName) }, { timeout: 100 }));
  } catch (_) {
    return true;
  }
}

function disableSubagent(prompt) {
  if (prompt.includes(SUBAGENT_OFF_MARKER)) return { decision: 'allow' };
  return {
    decision: 'allow',
    overwrite: {
      Prompt: prompt + '\n\n---\n' + SUBAGENT_OFF_MARKER,
    },
  };
}

function handlePreToolUse(payload) {
  const toolCall = payload.toolCall || {};
  if (toolCall.name === 'swarm') {
    const args = toolCall.args || {};
    if (args.action !== 'add' || args.fork || typeof args.brief !== 'string') {
      return { decision: 'allow' };
    }
    const workerName = String(args.name || '').trim().toLowerCase();
    if (SWARM_SYSTEM_WORKER_RE.test(workerName)) return { decision: 'allow' };

    const mode = readConversationMode(payload.conversationId) || getDefaultMode();
    if (!mode || mode === 'off') return { decision: 'allow' };
    if (!subagentMatches(workerName || 'swarm')) return { decision: 'allow' };
    if (args.brief.includes(SWARM_MARKER)) return { decision: 'allow' };

    return {
      decision: 'allow',
      overwrite: {
        brief: args.brief + '\n\n---\n' + getPonytailInstructions(mode),
      },
    };
  }

  if (toolCall.name !== 'invoke_subagent') return { decision: 'allow' };

  const args = toolCall.args || {};
  if (typeof args.Prompt !== 'string') return { decision: 'allow' };

  const defaultMode = getDefaultMode();
  const stored = readConversationMode(payload.conversationId);
  const mode = stored || defaultMode;
  const matched = subagentMatches(args.TypeName || '');

  if (!matched) {
    return defaultMode !== 'off' ? disableSubagent(args.Prompt) : { decision: 'allow' };
  }

  if (!mode || mode === defaultMode) return { decision: 'allow' };

  if (mode === 'off') {
    return disableSubagent(args.Prompt);
  }

  if (args.Prompt.includes(OVERRIDE_MARKER)) return { decision: 'allow' };

  return {
    decision: 'allow',
    overwrite: {
      Prompt:
        args.Prompt +
        OVERRIDE_MARKER +
        mode +
        ' (override any SessionStart ponytail instructions for this subtask)\n\n' +
        getPonytailInstructions(mode),
    },
  };
}

function dispatch(payload) {
  switch (payload.hookEventName) {
    case 'SessionStart':
      return handleSessionStart(payload);
    case 'PreInvocation':
      return handlePreInvocation(payload);
    case 'PreToolUse':
      return handlePreToolUse(payload);
    default:
      return {};
  }
}

let rawInput = '';
let finished = false;

function finish() {
  if (finished) return;
  finished = true;
  try {
    const payload = JSON.parse(rawInput.replace(/^\uFEFF/, '') || '{}');
    writeJson(dispatch(payload));
  } catch (_) {
    writeJson({});
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { rawInput += chunk; });
process.stdin.on('end', () => { finish(); process.exit(0); });
process.stdin.on('error', () => { finish(); process.exit(0); });
setTimeout(() => { finish(); process.exit(0); }, 1000);
