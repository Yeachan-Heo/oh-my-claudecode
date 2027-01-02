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

import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { isAuthenticationError, isContextLimitStop, isUserAbort } from './lib/stop-reasons.mjs';
import { atomicWriteFileSync } from './lib/atomic-write.mjs';
import {
  existsSync,
  lstatSync,
  readFileSync,
  mkdirSync,
  unlinkSync,
} from 'fs';
import { join, dirname, relative, sep } from 'path';
import { homedir } from 'os';
import { execFileSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';

hardenWindowsExeSearch();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const { readStdin } = await import(
  pathToFileURL(join(__dirname, 'lib', 'stdin.mjs')).href
);
const { resolveOmcStateRoot } = await import(pathToFileURL(join(__dirname, 'lib', 'state-root.mjs')).href);
const { BOUNDED_GIT_TIMEOUT_MS } = await import(
  pathToFileURL(join(__dirname, 'lib', 'bounded-git-timeout.mjs')).href
);

const DEFAULT_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs'];
const DEFAULT_MAX_FILES = 10;
const MARKER_FILENAME = 'code-simplifier-triggered.marker';

function readJsonFile(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

// Mirrors src/utils/paths.ts:getGlobalOmcConfigCandidates('config.json'):
// OMC_HOME alone when set; otherwise the XDG config root on Linux/Unix, then
// the legacy ~/.omc fallback. The first file that exists wins.
function getGlobalOmcConfigCandidates() {
  const explicitRoot = process.env.OMC_HOME?.trim();
  if (explicitRoot) return [join(explicitRoot, 'config.json')];

  const home = process.platform === 'win32'
    ? process.env.USERPROFILE || process.env.HOME || homedir()
    : process.env.HOME || homedir();
  const legacy = join(home, '.omc', 'config.json');
  if (process.platform === 'win32' || process.platform === 'darwin') return [legacy];

  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return [...new Set([join(configHome, 'omc', 'config.json'), legacy])];
}

function readOmcConfig() {
  for (const configPath of getGlobalOmcConfigCandidates()) {
    if (existsSync(configPath)) return readJsonFile(configPath);
  }
  return null;
}

function isEnabled(config) {
  return config?.codeSimplifier?.enabled === true;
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
  const fileList = files.map((f) => `  - ${f}`).join('\n');
  const fileArgs = files.join('\\n');
  return (
    `[CODE SIMPLIFIER] Recently modified files detected. Delegate to the ` +
    `code-simplifier agent to simplify the following files for clarity, ` +
    `consistency, and maintainability (without changing behavior):\n\n` +
    `${fileList}\n\n` +
    `Use: Task(subagent_type="oh-my-claudecode:code-simplifier", ` +
    `prompt="Simplify the recently modified files:\\n${fileArgs}")`
  );
}

async function main() {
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

    const cwd = data.cwd || data.directory || process.cwd();
    const stateDir = join(await resolveOmcStateRoot(cwd), 'state');
    const config = readOmcConfig();

    if (!isEnabled(config)) {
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
