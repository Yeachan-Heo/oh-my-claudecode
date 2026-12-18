/* global console, process */
/**
 * SessionStart hook of the beads task tracker. It runs beside scripts/session-start.mjs and prints its own
 * additionalContext, so the beads text does not compete for the shared SessionStart budget.
 *
 * - taskTool beads: the output of `bd prime --hook-json`. Without bd: the static instructions and the reason.
 *   Nothing is printed when the user's settings already run `bd prime` at SessionStart.
 * - taskTool beads-rust: the static instructions.
 * - any other value, builtin included: the .beads/ hint when OMC_BEADS_DETECT=1.
 *
 * The output is capped at 9500 characters. Every failure exits 0 without output.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { beadsDetectMessage } from './lib/beads-detect.mjs';
import { readStdin } from './lib/stdin.mjs';

const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
const CONTEXT_LIMIT = 9500;
const BD_PRIME_TIMEOUT_MS = 7000;

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function readJsonFile(path) {
  try {
    return parseObject(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

// A user SessionStart hook that runs `bd prime` makes this hook silent, so the prime is never printed twice.
function userRunsBdPrime(settingsPaths) {
  return settingsPaths.some((path) => {
    const groups = readJsonFile(path)?.hooks?.SessionStart;
    return Array.isArray(groups) && groups.some((group) =>
      (Array.isArray(group?.hooks) ? group.hooks : []).some((hook) =>
        typeof hook?.command === 'string' && /\bbd prime\b/.test(hook.command)));
  });
}

function runBdPrime(cwd) {
  const result = spawnSync('bd', ['prime', '--hook-json'], {
    cwd,
    encoding: 'utf8',
    timeout: BD_PRIME_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.error) {
    return { ok: false, reason: result.error.code === 'ENOENT' ? 'bd is not on PATH' : result.error.message };
  }
  if (result.status !== 0) {
    return { ok: false, reason: `bd prime ended with ${result.signal ?? `exit code ${result.status}`}` };
  }
  const context = parseObject(result.stdout).hookSpecificOutput?.additionalContext;
  if (typeof context === 'string') return { ok: true, context };
  return { ok: false, reason: 'bd prime printed no additionalContext' };
}

async function loadBeadsContext() {
  try {
    return await import(pathToFileURL(join(PLUGIN_ROOT, 'dist', 'hooks', 'beads-context', 'index.js')).href);
  } catch {
    return null;
  }
}

async function main() {
  const data = parseObject(await readStdin());
  const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  const configDir = getClaudeConfigDir();
  const omcConfig = readJsonFile(join(configDir, '.omc-config.json'));
  const taskTool = omcConfig.taskTool ?? 'builtin';

  let context = null;
  if (taskTool === 'beads' || taskTool === 'beads-rust') {
    const beads = await loadBeadsContext();
    if (!beads) return;
    const userPrime = taskTool === 'beads' && userRunsBdPrime([
      join(cwd, '.claude', 'settings.json'),
      join(cwd, '.claude', 'settings.local.json'),
      join(configDir, 'settings.json'),
    ]);
    if (!userPrime) {
      context = beads.buildBeadsContext(beads.getBeadsContextConfig(omcConfig), () => runBdPrime(cwd));
    }
  } else {
    context = await beadsDetectMessage({ cwd, env: process.env });
  }

  if (!context) return;
  console.log(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: String(context).slice(0, CONTEXT_LIMIT) },
  }));
}

main().catch(() => {});
