/**
 * `omc update --agents`: updates the outdated agent CLIs that are not running: the ones a team used, or every installed
 * built-in agent when none was used. The install command follows the real path of the program. Windows installs nothing: it
 * prints the command to paste.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { acquireFileLockSync, releaseFileLockSync } from '../../lib/file-lock.js';
import { isAutoUpdateDisabled } from '../../lib/security-config.js';
import { getProcessStartIdentitySync, isProcessAlive } from '../../platform/index.js';
import { probeTeamCli, type CliProbeResult } from '../../team/cli-detection.js';
import type { BuiltinAgentType } from '../../team/providers.js';
import { getOmcConfigDir } from '../../utils/config-dir.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { compareVersions } from '../../utils/semver-compare.js';
import { installedVersion, manualCheckTargets, runAgentCliCheck } from './check.js';
import { readAgentCliUpdateState, updateAgentCliUpdateState, type AgentCliVersions } from './state.js';

const AGENT_CLI_UPDATE_LOCK = 'agent-cli-update.lock';
const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const PS_TIMEOUT_MS = 5000;
const STDERR_TAIL_LINES = 5;
// Output of a command or of ps can be long; the default 1 MB buffer would stop a long one.
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const UP_TO_DATE_LINE = 'All agent CLIs are up to date.';
/** The lines shown while another update holds the lock. */
export const AGENT_CLI_UPDATING_LINES = ['An agent CLI update is running.', 'Wait until omc update --agents finishes.'] as const;

// Program names that differ from the agent name (the probe looks for these).
const BINARY_NAME: Partial<Record<BuiltinAgentType, string>> = { cursor: 'cursor-agent', antigravity: 'agy' };

// Own update command of an agent whose install is not managed by a package manager.
const OWN_UPDATE: Partial<Record<BuiltinAgentType, string[]>> = {
  antigravity: ['agy', 'update'],
  cursor: ['cursor-agent', 'update'],
  grok: ['grok', 'update'],
  opencode: ['opencode', 'upgrade'],
};

// npm package of an agent installed with `npm install -g`.
const NPM_PACKAGES: Partial<Record<BuiltinAgentType, string>> = {
  codex: '@openai/codex',
  gemini: '@google/gemini-cli',
  blackbox: '@blackbox_ai/blackbox-cli',
};

export interface AgentCliUpdateOptions {
  check?: boolean;
  auto?: boolean;
}

export interface AgentCliUpdateResult {
  lines: string[];
  failed: boolean;
}

export interface CommandResult {
  status: number | null;
  stderr: string;
}

/** What the update touches. The defaults run real programs; tests pass fakes. */
export interface AgentCliUpdateDeps {
  platform: NodeJS.Platform;
  probe(agent: BuiltinAgentType): CliProbeResult;
  /** Refreshes the versions; returns the agents whose version could not be checked. */
  check(agents: BuiltinAgentType[]): Promise<BuiltinAgentType[]>;
  run(argv: string[]): CommandResult;
  /** Output of `ps -axww -o args=`; undefined when ps fails. */
  readPs(): string | undefined;
  npmGlobalRoot(): string | undefined;
  realpath(path: string): string;
  /** The directory of the nearest package.json above the file, or undefined. */
  packageDirOf(file: string): string | undefined;
}

function nearestPackageDir(file: string): string | undefined {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

function runCommand(argv: string[]): CommandResult {
  const result = spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'ignore', 'pipe'],
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: COMMAND_TIMEOUT_MS,
    windowsHide: true,
  });
  return { status: result.status, stderr: result.error ? result.error.message : result.stderr };
}

function readPsOutput(): string | undefined {
  const result = spawnSync('ps', ['-axww', '-o', 'args='], {
    encoding: 'utf8',
    shell: false,
    maxBuffer: MAX_OUTPUT_BYTES,
    timeout: PS_TIMEOUT_MS,
    windowsHide: true,
  });
  return result.error || result.status !== 0 ? undefined : result.stdout;
}

function npmGlobalRoot(): string | undefined {
  const result = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', shell: false, timeout: PS_TIMEOUT_MS, windowsHide: true });
  if (result.error || result.status !== 0) return undefined;
  const root = result.stdout.trim();
  if (root === '') return undefined;
  try {
    return realpathSync.native(root);
  } catch {
    return root;
  }
}

const defaultDeps: AgentCliUpdateDeps = {
  platform: process.platform,
  probe: probeTeamCli,
  check: (agents) => runAgentCliCheck({ force: true, agents }),
  run: runCommand,
  readPs: readPsOutput,
  npmGlobalRoot,
  realpath: (path) => realpathSync.native(path),
  packageDirOf: nearestPackageDir,
};

function lockPath(): string {
  return getGlobalOmcStatePath(AGENT_CLI_UPDATE_LOCK);
}

/**
 * True while `omc update --agents` holds its lock, judged by the live owner PID recorded in it. A PID that now has another start
 * identity was reused, so it does not hold the lock. Reads only: taking the lock here would block a real update. A lock that
 * cannot be read counts as not running; an identity that cannot be read on either side keeps the PID holding the lock.
 */
export function agentCliUpdateRunning(): boolean {
  let lock: { pid?: unknown; start?: unknown } | null;
  try {
    lock = JSON.parse(readFileSync(lockPath(), 'utf8')) as { pid?: unknown; start?: unknown } | null;
  } catch {
    return false;
  }
  const pid = lock?.pid;
  if (typeof pid !== 'number' || pid <= 0 || !isProcessAlive(pid)) return false;
  if (typeof lock?.start === 'string' && lock.start !== '') {
    const current = getProcessStartIdentitySync(pid);
    if (current !== null && current !== lock.start) return false;
  }
  return true;
}

function normalize(path: string): string {
  return path.replace(/\\/g, '/');
}

type Layout =
  | { kind: 'npm' }
  | { kind: 'brew'; formula: string }
  | { kind: 'cask'; cask: string }
  | { kind: 'uv' }
  | { kind: 'other-tool' }
  | { kind: 'standalone' };

function layoutOf(realPath: string, npmRoot: string | undefined): Layout {
  const path = normalize(realPath);
  if (npmRoot !== undefined && path.startsWith(`${normalize(npmRoot)}/`)) return { kind: 'npm' };
  const cellar = /\/Cellar\/([^/]+)\//.exec(path);
  if (cellar) return { kind: 'brew', formula: cellar[1] };
  const caskroom = /\/Caskroom\/([^/]+)\//.exec(path);
  if (caskroom) return { kind: 'cask', cask: caskroom[1] };
  if (path.includes('/uv/tools/openhands/')) return { kind: 'uv' };
  if (path.includes('/node_modules/')) return { kind: 'other-tool' };
  return { kind: 'standalone' };
}

function npmPackageFor(agent: BuiltinAgentType, installed: string): string | undefined {
  if (agent === 'opencode') return compareVersions(installed, '2.0.0') >= 0 ? '@opencode/cli' : 'opencode-ai';
  return NPM_PACKAGES[agent];
}

/** The agent's own update command for a standalone install. Codex has one from 0.126.0 on. */
function ownUpdate(agent: BuiltinAgentType, installed: string): string[] | undefined {
  if (agent === 'codex') return compareVersions(installed, '0.126.0') >= 0 ? ['codex', 'update'] : undefined;
  return OWN_UPDATE[agent];
}

/**
 * The command Windows users paste to update the agent, or undefined when none is known. Nothing is run. The npm command is
 * given only when npm's global package sits beside the program (`node_modules` next to the npm shim); the file is checked, not run.
 */
function windowsUpdateCommand(agent: BuiltinAgentType, installed: string, binaryPath: string | undefined): string | undefined {
  const pkg = npmPackageFor(agent, installed);
  if (pkg !== undefined && binaryPath !== undefined && existsSync(join(dirname(binaryPath), 'node_modules', ...pkg.split('/'), 'package.json'))) {
    return `npm install -g ${pkg}@latest`;
  }
  return ownUpdate(agent, installed)?.join(' ');
}

function isUnder(path: string, dir: string): boolean {
  return path.startsWith(`${normalize(dir).replace(/\/+$/, '')}/`);
}

/**
 * True when mise, Volta, asdf or pnpm installed the program: its file is their shim or their script, so no update command fits.
 * VOLTA_HOME and PNPM_HOME count only for a program under them; PNPM_HOME also needs a pnpm global store there (`global/`),
 * since a directory shared with other programs is not pnpm's.
 */
function managedByOtherTool(binaryPath: string, realPath: string): boolean {
  const name = normalize(realPath).split('/').pop();
  if (name === 'mise' || name === 'volta-shim') return true;
  const path = normalize(binaryPath);
  const voltaHome = process.env.VOLTA_HOME;
  if (voltaHome && isUnder(path, voltaHome)) return true;
  const pnpmHome = process.env.PNPM_HOME;
  if (pnpmHome && isUnder(path, pnpmHome) && existsSync(join(pnpmHome, 'global'))) return true;
  return path.includes('/shims/') || path.includes('/.volta/') || path.includes('/.asdf/') || path.includes('/pnpm/');
}

/**
 * The command that updates the agent, as an argv, or undefined when another tool installed it (Volta, mise, asdf, pnpm, bun) or
 * no command is known.
 */
export function updatePlan(agent: BuiltinAgentType, binaryPath: string, realPath: string, installed: string, npmRoot?: string): string[] | undefined {
  if (managedByOtherTool(binaryPath, realPath)) return undefined;
  const layout = layoutOf(realPath, npmRoot);
  switch (layout.kind) {
    case 'npm': {
      const pkg = npmPackageFor(agent, installed);
      return pkg === undefined ? undefined : ['npm', 'install', '-g', `${pkg}@latest`];
    }
    case 'brew': return ['brew', 'upgrade', layout.formula];
    case 'cask': return ['brew', 'upgrade', '--cask', layout.cask];
    case 'uv': return ['uv', 'tool', 'upgrade', 'openhands'];
    case 'other-tool': return undefined;
    case 'standalone': return ownUpdate(agent, installed);
  }
}

function prefixThrough(path: string, marker: string): string | undefined {
  const index = path.indexOf(marker);
  return index < 0 ? undefined : path.slice(0, index + marker.length);
}

/** The directory of the install that a running copy of the program would belong to, with a trailing slash; undefined when unknown. */
function installDirOf(realPath: string, npmRoot: string | undefined, packageDirOf: (file: string) => string | undefined): string | undefined {
  const path = normalize(realPath);
  const layout = layoutOf(realPath, npmRoot);
  switch (layout.kind) {
    case 'npm': {
      const dir = packageDirOf(realPath);
      return dir === undefined ? undefined : `${normalize(dir)}/`;
    }
    case 'brew': return prefixThrough(path, `/Cellar/${layout.formula}/`);
    case 'cask': return prefixThrough(path, `/Caskroom/${layout.cask}/`);
    case 'uv': return prefixThrough(path, '/uv/tools/openhands/');
    default: return undefined;
  }
}

export interface RunningProgram {
  /** Program file name, e.g. `codex` or `cursor-agent`. */
  name: string;
  binaryPath: string;
  realPath: string;
  installDir?: string;
}

/** True when a line of `ps -axww -o args=` shows the program running. The rule is wide on purpose: a false busy only skips. */
export function isAgentRunning(psOutput: string, program: RunningProgram): boolean {
  const needles = [program.binaryPath, program.realPath, program.installDir].filter((needle): needle is string => !!needle);
  for (const line of psOutput.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    if (line.split(/\s+/).some((word) => (word.split(/[\\/]/).pop() ?? word) === program.name)) return true;
    if (needles.some((needle) => line.includes(needle))) return true;
    if (program.name === 'cursor-agent' && line.includes('cursor-agent/versions/')) return true;
  }
  return false;
}

function binaryNameOf(agent: BuiltinAgentType): string {
  return BINARY_NAME[agent] ?? agent;
}

function outdatedAgents(entries: Record<string, AgentCliVersions>, targets: readonly BuiltinAgentType[]): Array<{ agent: BuiltinAgentType; installed: string; latest: string }> {
  const result: Array<{ agent: BuiltinAgentType; installed: string; latest: string }> = [];
  for (const agent of targets) {
    const entry = entries[agent];
    if (entry && compareVersions(entry.latest, entry.installed) > 0) result.push({ agent, installed: entry.installed, latest: entry.latest });
  }
  return result;
}

function appendLog(lines: string[]): void {
  if (lines.length === 0) return;
  const file = join(getOmcConfigDir(), 'agent-cli-updates.log');
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, lines.map((line) => `${new Date().toISOString()} ${line}\n`).join(''));
}

/**
 * Checks the agents for the newest versions, then updates the outdated ones that are not running, one by one under a lock.
 * `check` only lists them. `auto` skips a version already in `tried` and writes the lines to the update log.
 */
export async function updateAgents(options: AgentCliUpdateOptions = {}, deps: AgentCliUpdateDeps = defaultDeps): Promise<AgentCliUpdateResult> {
  if (options.auto && isAutoUpdateDisabled()) return { lines: [], failed: false };
  const targets = manualCheckTargets(readAgentCliUpdateState(), Date.now());
  const unchecked = (await deps.check(targets)).map((agent) => `${agent}: could not check the newest version`);
  const state = readAgentCliUpdateState();
  const outdated = outdatedAgents(state.agents, targets);
  if (outdated.length === 0) {
    if (unchecked.length > 0) {
      if (options.auto) appendLog(unchecked);
      return { lines: unchecked, failed: false };
    }
    return { lines: options.auto ? [] : [UP_TO_DATE_LINE], failed: false };
  }

  if (options.check) {
    return { lines: [...outdated.map((item) => `${item.agent}: update available ${item.installed} -> ${item.latest}`), ...unchecked], failed: false };
  }

  const handle = acquireFileLockSync(lockPath());
  if (handle === null) {
    if (options.auto) appendLog(unchecked);
    return { lines: options.auto ? [] : [...AGENT_CLI_UPDATING_LINES], failed: false };
  }
  const lines: string[] = [...unchecked];
  const versions: Record<string, AgentCliVersions> = {};
  const tried: Record<string, string> = {};
  let failed = false;
  try {
    const npmRoot = deps.platform === 'win32' ? undefined : deps.npmGlobalRoot();
    for (const { agent, installed, latest } of outdated) {
      if (options.auto && state.tried[agent] === latest) continue;
      const probed = deps.probe(agent);
      if (!probed.found) continue;
      const before = installedVersion(agent, probed) ?? installed;
      // Already at the newest version since the state was written: nothing to install.
      if (compareVersions(before, latest) >= 0) continue;
      if (deps.platform === 'win32') {
        const otherTool = probed.path !== undefined && managedByOtherTool(probed.path, deps.realpath(probed.path));
        const pasteCommand = otherTool ? undefined : windowsUpdateCommand(agent, before, probed.path);
        lines.push(pasteCommand === undefined
          ? `${agent}: installed by another tool; update it there`
          : `${agent}: run this to update: ${pasteCommand}`);
        continue;
      }
      if (probed.path === undefined) {
        lines.push(`${agent}: skipped, its install path is unknown`);
        continue;
      }
      const binaryPath = probed.path;
      const realPath = deps.realpath(binaryPath);
      const argv = updatePlan(agent, binaryPath, realPath, before, npmRoot);
      if (argv === undefined) {
        lines.push(`${agent}: installed by another tool; update it there`);
        continue;
      }
      // Checked right before each program, since the previous update may have taken a while.
      const ps = deps.readPs();
      const program: RunningProgram = { name: binaryNameOf(agent), binaryPath, realPath, installDir: installDirOf(realPath, npmRoot, deps.packageDirOf) };
      if (ps === undefined || isAgentRunning(ps, program)) {
        lines.push(`${agent}: skipped, it is running; run omc update --agents again when it is idle`);
        continue;
      }
      const command = argv.join(' ');
      const result = deps.run(argv);
      if (result.status !== 0) {
        failed = true;
        lines.push(`${agent}: update failed (exit ${result.status ?? 'unknown'}): ${command}`);
        for (const line of result.stderr.split(/\r?\n/).filter((item) => item.trim() !== '').slice(-STDERR_TAIL_LINES)) lines.push(`  ${line}`);
        continue;
      }
      const after = deps.probe(agent);
      const afterVersion = after.found ? installedVersion(agent, after) : undefined;
      if (afterVersion === undefined) {
        // The command exited 0 but the new version is unknown: the old version is not shown, and nothing is recorded as tried.
        lines.push(`${agent}: updated with "${command}", but its new version could not be read`);
        continue;
      }
      versions[agent] = { installed: afterVersion, latest };
      if (compareVersions(afterVersion, latest) >= 0) {
        lines.push(`${agent}: updated ${before} -> ${afterVersion}`);
      } else {
        lines.push(`${agent}: still ${afterVersion} after "${command}"; this installer may not have ${latest} yet`);
        tried[agent] = latest;
      }
    }
    if (Object.keys(versions).length > 0 || Object.keys(tried).length > 0) {
      updateAgentCliUpdateState((current) => ({
        ...current,
        agents: { ...current.agents, ...versions },
        tried: { ...current.tried, ...tried },
      }));
    }
  } finally {
    releaseFileLockSync(handle);
  }
  // Nothing was updated, skipped or failed: the outdated agents were already current when probed, so say it is up to date.
  if (lines.length === 0 && !options.auto) lines.push(UP_TO_DATE_LINE);
  if (options.auto) appendLog(lines);
  return { lines, failed };
}
