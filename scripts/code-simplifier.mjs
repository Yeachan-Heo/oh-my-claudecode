#!/usr/bin/env node

/**
 * OMC Code Simplifier Stop Hook (Node.js)
 *
 * Intercepts Stop events to automatically delegate recently modified source files
 * to the code-simplifier agent for cleanup and simplification.
 *
 * Opt-in via the global OMC config.json: { "codeSimplifier": { "enabled": true } }
 * ($OMC_HOME/config.json, else ${XDG_CONFIG_HOME:-~/.config}/omc/config.json on
 * Linux/Unix, with legacy ~/.omc/config.json as the fallback)
 * Default: disabled (must explicitly opt in)
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  unlinkSync,
} from 'fs';
import { join, relative, sep } from 'path';
import { execFileSync } from 'child_process';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import { BOUNDED_GIT_TIMEOUT_MS } from './lib/bounded-git-timeout.mjs';
import { atomicWriteFileSync } from './lib/atomic-write.mjs';
import { jevNoulOf, jevStateIds, recordJevApplied, recordJevShadow, setJevHookContext, setJevSessionId } from './lib/jev-shadow.mjs';
import { JEV_POINTS } from './lib/jev-points.mjs';
import { loadContextText } from './lib/context-text-loader.mjs';
import { yieldToDispatcher } from './lib/stop-primary.mjs';
import { isAuthenticationError, isContextLimitStop, isUserAbort } from './lib/stop-reasons.mjs';
import { isCodeSimplifierEnabled, readGlobalOmcConfig } from './lib/global-omc-config.mjs';

// Opt-in text cleaning (OMC_CONTEXT_TEXT_SANITIZE=1 or true): file names from git are escaped, not cleaned, only when the switch is on.
let contextText = null;
const DEFAULT_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs'];
const DEFAULT_MAX_FILES = 10;
const MARKER_FILENAME = 'code-simplifier-triggered.marker';
const SIMPLIFIER_TRIGGER_QUESTIONS = JEV_POINTS['simplifier-trigger'].variants.script.questionSets[0];

// OMC_JEV_SIMPLIFIER_APPLY=1 lets an active `simplifier-trigger` answer skip the reminder
// when the probability of "yes" is below this value. Off by default.
const SIMPLIFIER_SKIP_BELOW = 0.5;

function isSimplifierApplyEnabled(env = process.env) {
  return ['1', 'true'].includes(String(env.OMC_JEV_SIMPLIFIER_APPLY ?? '').trim().toLowerCase());
}

// True when a component below base, down to filePath itself, is a symbolic link. The base is not checked: it may be a link.
function pathHasSymbolicLink(base, filePath) {
  let current = base;
  for (const part of relative(base, filePath).split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      // A missing component is not a link.
    }
  }
  return false;
}

// Unquoted paths keep non-ASCII names matching the extension filter, and --diff-filter=d drops deleted files.
function getModifiedFiles(cwd, extensions, maxFiles) {
  try {
    const output = execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', 'diff', 'HEAD', '--name-only', '--diff-filter=d'], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: BOUNDED_GIT_TIMEOUT_MS,
      windowsHide: true,
    });

    return output
      .trim()
      .split('\n')
      .filter((f) => f.trim().length > 0)
      .filter((f) => extensions.some((ext) => f.endsWith(ext)))
      .slice(0, maxFiles);
  } catch {
    return [];
  }
}

function buildMessage(files) {
  // With the text cleaning switch on, a name that contains a character the cleaning removes is written as a double-quoted
  // JSON string with \uXXXX escapes; every other name stays exactly as git printed it. A cleaned name would point the
  // simplifier at a file that does not exist.
  const shown = contextText ? files.map((f) => contextText.escapeIdentifier(f)) : files;
  const escaped = shown.some((f, index) => f !== files[index]);
  const decodeRule = 'a name in double quotes is a JSON string: its \\uXXXX escapes stand for characters that are not shown; decode them to get the exact name';
  const escapedNote = escaped ? `Note: ${decodeRule}.\n\n` : '';
  const fileList = shown.map((f) => `  - ${f}`).join('\n');
  const fileArgs = shown.join('\\n');
  return (
    `[CODE SIMPLIFIER] Recently modified files detected. Delegate to the ` +
    `code-simplifier agent to simplify the following files for clarity, ` +
    `consistency, and maintainability (without changing behavior):\n\n` +
    `${fileList}\n\n` +
    escapedNote +
    `Use: Task(subagent_type="oh-my-claudecode:code-simplifier", ` +
    `prompt="Simplify the recently modified files${escaped ? ` (${decodeRule})` : ''}:\\n${fileArgs}")`
  );
}

async function main() {
  if (yieldToDispatcher()) return;
  try {
    const input = await readStdin();
    let data = {};
    try {
      data = JSON.parse(input);
    } catch {
      process.stdout.write(JSON.stringify({ continue: true }) + '\n');
      return;
    }
    // A Stop at a full context, a user abort and an authentication error are never blocked, and pass before any state is read or written.
    if (isContextLimitStop(data) || isUserAbort(data) || isAuthenticationError(data)) {
      process.stdout.write(JSON.stringify({ continue: true }) + '\n');
      return;
    }
    setJevSessionId(data.session_id || data.sessionId, data.agent_id || data.agentId);
    contextText = await loadContextText();

    const cwd = data.cwd || data.directory || process.cwd();
    await setJevHookContext(data);
    const stateDir = join(await resolveOmcStateRoot(cwd), 'state');
    const config = readGlobalOmcConfig();

    if (!isCodeSimplifierEnabled(config)) {
      process.stdout.write(JSON.stringify({ continue: true }) + '\n');
      return;
    }

    const markerPath = join(stateDir, MARKER_FILENAME);

    // If already triggered this turn, clear marker and allow stop
    if (existsSync(markerPath)) {
      try {
        unlinkSync(markerPath);
      } catch {
        // ignore
      }
      process.stdout.write(JSON.stringify({ continue: true }) + '\n');
      return;
    }

    const extensions = config?.codeSimplifier?.extensions ?? DEFAULT_EXTENSIONS;
    const maxFiles = config?.codeSimplifier?.maxFiles ?? DEFAULT_MAX_FILES;
    const files = getModifiedFiles(cwd, extensions, maxFiles);

    if (files.length === 0) {
      process.stdout.write(JSON.stringify({ continue: true }) + '\n');
      return;
    }

    const jevResult = recordJevShadow({
      point: 'simplifier-trigger',
      state: { ...jevStateIds({ cwd }), files, source: 'code-simplifier-stop' },
      questions: SIMPLIFIER_TRIGGER_QUESTIONS,
      heuristic: true,
      permissionMode: data.permission_mode,
      // The answer is read only with OMC_JEV_SIMPLIFIER_APPLY; without it the Stop does not wait for it.
      waitForAnswer: isSimplifierApplyEnabled(),
    });

    // OMC_JEV_SIMPLIFIER_APPLY=1: an active answer below SIMPLIFIER_SKIP_BELOW skips the reminder.
    // No trigger marker is written, so the next Stop asks again while the files stay modified.
    if (isSimplifierApplyEnabled()) {
      const noul = jevNoulOf(jevResult, 'simplification_worthy');
      if (noul !== undefined && noul < SIMPLIFIER_SKIP_BELOW) {
        recordJevApplied('simplifier-trigger', {
          action: { from: 'remind', to: 'skip', noul },
        });
        process.stdout.write(JSON.stringify({ continue: true }) + '\n');
        return;
      }
    }

    // A link on the marker path is never written through. Without a marker a block would repeat at every Stop, so the Stop ends here.
    if (pathHasSymbolicLink(stateDir, markerPath)) {
      process.stdout.write(JSON.stringify({ continue: true }) + '\n');
      return;
    }

    // Write trigger marker to prevent re-triggering within this turn cycle
    try {
      if (!existsSync(stateDir)) {
        mkdirSync(stateDir, { recursive: true });
      }
      atomicWriteFileSync(markerPath, new Date().toISOString());
    } catch {
      // best-effort — proceed even if marker write fails
    }

    process.stdout.write(
      JSON.stringify({ decision: 'block', reason: buildMessage(files) }) + '\n',
    );
  } catch (error) {
    try {
      process.stderr.write(`[code-simplifier] Error: ${error?.message || error}\n`);
    } catch {
      // ignore
    }
    try {
      process.stdout.write(JSON.stringify({ continue: true }) + '\n');
    } catch {
      process.exit(0);
    }
  }
}

process.on('uncaughtException', (error) => {
  try {
    process.stderr.write(`[code-simplifier] Uncaught: ${error?.message || error}\n`);
  } catch {
    // ignore
  }
  try {
    process.stdout.write(JSON.stringify({ continue: true }) + '\n');
  } catch {
    // ignore
  }
  process.exit(0);
});

process.on('unhandledRejection', (error) => {
  try {
    process.stderr.write(`[code-simplifier] Unhandled: ${error?.message || error}\n`);
  } catch {
    // ignore
  }
  try {
    process.stdout.write(JSON.stringify({ continue: true }) + '\n');
  } catch {
    // ignore
  }
  process.exit(0);
});

// Safety timeout: force exit after 10 seconds to prevent hook from hanging
const safetyTimeout = setTimeout(() => {
  try {
    process.stderr.write('[code-simplifier] Safety timeout reached, forcing exit\n');
  } catch {
    // ignore
  }
  try {
    process.stdout.write(JSON.stringify({ continue: true }) + '\n');
  } catch {
    // ignore
  }
  process.exit(0);
}, 10000);

main().finally(() => {
  clearTimeout(safetyTimeout);
});
