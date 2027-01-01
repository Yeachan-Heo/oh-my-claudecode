/**
 * Permission profiles of team workers, selected by OMC_TEAM_WORKER_PERMISSIONS.
 *
 * `bypass` (the default, and the value when the variable is unset) keeps each provider's own approval-bypass
 * flag, so existing launches are unchanged. `guarded` replaces that flag with a profile that never waits for a
 * human answer and refuses what the profile does not allow. `probe` keeps the bypass only when the host has no
 * permission policy configured; with a policy it drops the bypass and leaves the host's own mode in place.
 * Only Claude and Codex have profiles; the other providers keep their bypass.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { absoluteDirRule } from '../lib/absolute-dir-rule.js';
import { loadConfig } from '../config/loader.js';
import { listAgentNames, parseDisallowedTools } from '../agents/utils.js';
import { collectEvidence, settingValues, type EvidenceOptions } from '../policy/evidence.js';
import { resolveOmcCliPrefix } from '../utils/omc-cli-rendering.js';
import type { WorkerProfile } from '../policy/vocabulary.js';
import {
  CLAUDE_EMPTY_MCP_CONFIG,
  CODEX_FEATURE_ARGS,
  claudeRestrictArgs,
  codexRestrictArgs,
  restrictedSurfaceEnabled,
} from '../../scripts/lib/restricted-surface.mjs';
import type { CliHome } from '../shared/types.js';
import type { CliAgentType } from './model-contract.js';
import { cliHomeEnv } from './stage-router.js';

export type WorkerPermissionSwitch = 'bypass' | 'guarded' | 'probe';

export interface WorkerPermissionRequest {
  agentType: CliAgentType;
  /** Role of the worker, set only when the task names it explicitly. A role guessed from the task text never selects a profile. */
  role?: string;
  /** Worker name; the read profile lets the worker write its protocol files in `<stateRoot>/workers/<workerName>`. */
  workerName?: string;
  cwd?: string;
  stateRoot?: string;
  outputFile?: string;
  /**
   * CLI account of the worker. Its CLI home holds the policy that the probe reads and the Codex config that decides which
   * MCP servers a read role switches off.
   */
  cliHome?: CliHome;
  env?: NodeJS.ProcessEnv;
  omcAvailable?: boolean;
  /** Where the probe reads the Claude Code settings from; the defaults are the platform and config directory locations. */
  evidence?: EvidenceOptions;
}

/**
 * `bypass` keeps the provider's bypass flag. `profile` and `native` drop it and launch with `flags`. `profile` names the
 * profile the policy compares with: bypass, guarded, probe (a host mode kept) or read (the read profile of a role).
 */
export interface WorkerPermission {
  mode: 'bypass' | 'profile' | 'native';
  profile: WorkerProfile;
  flags: string[];
  reason: string;
}

/**
 * Claude asks for consent in the pane unless denyInsteadOfPrompting is set. The auto mode is not used here: it
 * is only available when the host probe confirms it (the probe is run by the owner), so guarded Claude workers
 * use acceptEdits and the allowed tools.
 */
const DENY_INSTEAD_OF_PROMPTING_SETTINGS = '{"permissions":{"denyInsteadOfPrompting":true}}';

/** Claude settings that set how a session asks for permission. Any one of them configures a policy. */
const CLAUDE_PERMISSION_PATHS: readonly (readonly string[])[] = [
  ['permissions', 'allow'],
  ['permissions', 'deny'],
  ['permissions', 'ask'],
  ['permissions', 'defaultMode'],
];

/** Codex top-level keys that configure a policy. */
const CODEX_POLICY_KEYS: ReadonlySet<string> = new Set(['approval_policy', 'sandbox_mode', 'profile']);

/**
 * Tools the read profile denies. Edit and Bash are not denied: a deny rule beats an allow rule, so denying them would
 * also block the team API rule and the protocol write. Host allow rules for Edit and Bash therefore still apply here, and
 * the PreToolUse hook judges them for the worker (scripts/pre-tool-enforcer.mjs, evaluateTeamReadWorker), using OMC_TEAM_ROLE, when the launch set OMC_TEAM_READ_GUARD=1 (isReadRoleGuarded).
 */
const READ_PROFILE_DENIED_TOOLS: readonly string[] = ['Write', 'NotebookEdit', 'MultiEdit', 'PowerShell', 'Monitor'];

/** Name of the log that records an unreadable permission policy, in the team state root. */
const PERMISSION_PROBE_LOG = 'permission-probe.log';

/** Name of the file that holds the empty Claude MCP configuration of a read worker on win32, in the team state root. */
const CLAUDE_EMPTY_MCP_CONFIG_FILE = 'claude-empty-mcp.json';

/**
 * Roles that deny Write and Edit but run commands: verifier runs the tests and scientist runs the analyses. The read
 * profile refuses every command except the team API, so these two keep the guarded profile.
 */
const COMMAND_RUNNING_ROLES: ReadonlySet<string> = new Set(['scientist', 'verifier']);

let readOnlyRoles: ReadonlySet<string> | undefined;

/**
 * Roles whose agent definition denies both Write and Edit, counted from the agent files on first use, except the
 * roles that must run commands. A role outside this set keeps the guarded profile.
 */
export function readOnlyAgentRoles(): ReadonlySet<string> {
  if (!readOnlyRoles) {
    readOnlyRoles = new Set(
      listAgentNames().filter((name) => {
        if (COMMAND_RUNNING_ROLES.has(name)) return false;
        const denied = parseDisallowedTools(name) ?? [];
        return denied.includes('Write') && denied.includes('Edit');
      }),
    );
  }
  return readOnlyRoles;
}

/**
 * Whether a role is a read role, whatever the provider: its explicit name is one of readOnlyAgentRoles().
 */
export function isReadOnlyRole(role: string | undefined): boolean {
  return role !== undefined && readOnlyAgentRoles().has(role);
}

/**
 * Whether a team worker runs as a read role: a Claude worker whose explicit role is one of readOnlyAgentRoles(). Such a worker
 * cannot run mkdir or touch (the read guard refuses them), so the leader creates its protocol files before the launch and the
 * worker changes them with Edit (writeWorkerOverlay in worker-bootstrap.ts). Other providers have no Edit tool and keep the old overlay.
 */
export function isReadOnlyTeamWorker(agentType: string, role: string | undefined): boolean {
  return agentType === 'claude' && isReadOnlyRole(role);
}

/**
 * Whether the launch guards a read-role worker: `guarded` gives it the read profile, and `probe` keeps the host mode with the
 * PreToolUse check still judging it. The answer comes from the switch, not from the probe result, so a probe without a policy
 * (a bypass launch) is guarded too. Under `bypass` the worker is not guarded here. getWorkerEnv writes the answer as OMC_TEAM_READ_GUARD=1.
 */
export function isReadRoleGuarded(agentType: string, role: string | undefined, env: NodeJS.ProcessEnv): boolean {
  return isReadOnlyTeamWorker(agentType, role) && readWorkerPermissionSwitch(env) !== 'bypass';
}

export function parseWorkerPermissionSwitch(value: string | undefined): WorkerPermissionSwitch {
  const trimmed = value?.trim() ?? '';
  const normalized = trimmed.toLowerCase();
  if (normalized === '' || normalized === 'bypass') return 'bypass';
  if (normalized === 'guarded' || normalized === 'probe') return normalized;
  throw new Error(`Invalid OMC_TEAM_WORKER_PERMISSIONS value "${trimmed}": use bypass, guarded or probe`);
}

function readWorkerPermissionSwitch(env: NodeJS.ProcessEnv): WorkerPermissionSwitch {
  return parseWorkerPermissionSwitch(env.OMC_TEAM_WORKER_PERMISSIONS);
}

export function resolveWorkerPermission(request: WorkerPermissionRequest): WorkerPermission {
  const env = request.env ?? process.env;
  const switchValue = readWorkerPermissionSwitch(env);
  if (switchValue === 'bypass' || (request.agentType !== 'claude' && request.agentType !== 'codex')) {
    return {
      mode: 'bypass',
      profile: 'bypass',
      flags: [],
      reason: 'provider bypass (OMC_TEAM_WORKER_PERMISSIONS is unset, bypass, or the provider has no profile)',
    };
  }
  if (switchValue === 'probe') return probeProfile(request, env);
  return guardedProfile(request, env);
}

function guardedProfile(request: WorkerPermissionRequest, env: NodeJS.ProcessEnv): WorkerPermission {
  const addDir = request.stateRoot ? ['--add-dir', request.stateRoot] : [];
  const readOnly = request.role !== undefined && readOnlyAgentRoles().has(request.role);
  if (request.agentType === 'codex') {
    // A read role keeps its MCP servers, web search and native subagents out (the restricted surface).
    let restricted: ReturnType<typeof codexRestrictArgs> | undefined;
    if (readOnly && restrictedSurfaceEnabled(env, true)) {
      const home = codexWorkerHome(env, request.cliHome);
      if ('unknown' in home) {
        // With an unknown home no server is switched off by name: a name may not exist in the home the worker reads.
        // The feature switches do not depend on the home, so web search and the native subagents stay off.
        logPermissionNote(request, `read role MCP servers stay on: ${home.unknown}`);
        restricted = { args: [...CODEX_FEATURE_ARGS], skipped: [] };
      } else {
        restricted = codexRestrictArgs({ env: home.env, cwd: request.cwd });
      }
    }
    for (const note of restricted?.skipped ?? []) logPermissionNote(request, note);
    return {
      mode: 'profile',
      profile: 'guarded',
      flags: ['-s', 'workspace-write', '-a', 'never', ...addDir, ...(restricted?.args ?? [])],
      reason: 'guarded codex worker: workspace-write, approval never asked',
    };
  }
  const prefix = resolveOmcCliPrefix({ env, omcAvailable: request.omcAvailable });
  if (readOnly) {
    return readOnlyClaudeProfile(request, prefix, addDir, env);
  }
  const allowed = [`Bash(${prefix} team api:*)`, ...readWorkerAllow(request.cwd)];
  return {
    mode: 'profile',
    profile: 'guarded',
    flags: [
      '--permission-mode',
      'acceptEdits',
      '--settings',
      DENY_INSTEAD_OF_PROMPTING_SETTINGS,
      ...addDir,
      '--allowedTools',
      ...allowed,
    ],
    reason: 'guarded claude worker: acceptEdits, denied instead of prompted, team api and team.workerAllow tools',
  };
}

function readOnlyClaudeProfile(request: WorkerPermissionRequest, prefix: string, addDir: string[], env: NodeJS.ProcessEnv): WorkerPermission {
  // The team API runs under the prefix the worker is told to use: `omc` on the PATH, or the plugin bridge command.
  const allowed = ['Read', 'Grep', 'Glob', `Bash(${prefix} team api:*)`];
  // The worker writes its protocol files (ready marker, status, heartbeat, shutdown ack) in its own directory only.
  if (request.stateRoot && request.workerName) {
    allowed.push(absoluteDirRule('Edit', resolve(request.stateRoot, 'workers', request.workerName)));
  }
  const restrict = restrictedSurfaceEnabled(env, true) ? claudeRestrictArgs(claudeMcpConfigArg(request)) : [];
  return {
    mode: 'profile',
    profile: 'read',
    flags: [
      '--permission-mode',
      'dontAsk',
      ...restrict,
      '--allowedTools',
      ...allowed,
      '--disallowedTools',
      ...READ_PROFILE_DENIED_TOOLS,
      ...addDir,
    ],
    reason: 'read profile claude worker: dontAsk, read tools, team api and the own worker directory only',
  };
}

/**
 * The Claude MCP configuration with no server, as a file in the team state root on win32. The native launch line puts
 * double quotes around each word, which mangles the inline JSON, so a path is passed there. Other platforms, and a
 * request without a state root, keep the inline JSON.
 */
function claudeMcpConfigArg(request: WorkerPermissionRequest): string | undefined {
  if (process.platform !== 'win32' || !request.stateRoot) return undefined;
  mkdirSync(request.stateRoot, { recursive: true });
  const file = join(request.stateRoot, CLAUDE_EMPTY_MCP_CONFIG_FILE);
  writeFileSync(file, CLAUDE_EMPTY_MCP_CONFIG, 'utf8');
  return file;
}

type ProbeOutcome =
  | { status: 'unconfigured' }
  | { status: 'configured' }
  | { status: 'unreadable'; reason: string };

/**
 * `probe`: the bypass is kept only when no permission policy is configured. A configured policy drops the bypass and
 * keeps the host's mode, with denied prompts for Claude. An unreadable policy gives no bypass and one log line.
 */
function probeProfile(request: WorkerPermissionRequest, env: NodeJS.ProcessEnv): WorkerPermission {
  const outcome = request.agentType === 'claude' ? probeClaudeSettings(request) : probeCodexSettings(request, env);
  if (outcome.status === 'unreadable') {
    logPermissionNote(request, outcome.reason);
    return {
      mode: 'native',
      profile: 'probe',
      flags: nativeFlags(request, env),
      reason: `permission policy unreadable (${outcome.reason}): no bypass, host mode kept`,
    };
  }
  if (outcome.status === 'configured') {
    return {
      mode: 'native',
      profile: 'probe',
      flags: nativeFlags(request, env),
      reason: 'permission policy configured: no bypass, host mode kept',
    };
  }
  return { mode: 'bypass', profile: 'bypass', flags: [], reason: 'no permission policy configured: provider bypass' };
}

/**
 * Flags of a native launch. The host mode stays, so the flags only deny prompts and let a worker reach the team API
 * and its state root. Codex gets only the state root: its approval policy is the host's.
 */
function nativeFlags(request: WorkerPermissionRequest, env: NodeJS.ProcessEnv): string[] {
  const addDir = request.stateRoot ? ['--add-dir', request.stateRoot] : [];
  if (request.agentType !== 'claude') return addDir;
  const prefix = resolveOmcCliPrefix({ env, omcAvailable: request.omcAvailable });
  return ['--settings', DENY_INSTEAD_OF_PROMPTING_SETTINGS, ...addDir, '--allowedTools', `Bash(${prefix} team api:*)`];
}

function probeClaudeSettings(request: WorkerPermissionRequest): ProbeOutcome {
  try {
    const evidence = collectEvidence({ cwd: request.cwd, ...request.evidence });
    const configured = CLAUDE_PERMISSION_PATHS.some((path) => settingValues(evidence, path).length > 0);
    return configured ? { status: 'configured' } : { status: 'unconfigured' };
  } catch (error) {
    // The evidence error names the file and the reason, never the content of a rule.
    return { status: 'unreadable', reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown error' };
  }
}

/** The Codex home a worker starts with, as an env that carries its CODEX_HOME, or the reason that home cannot be told. */
export type CodexWorkerHome = { env: NodeJS.ProcessEnv } | { unknown: string };

/**
 * The Codex home a worker reads its config from. An account names it: the worker's provider env sets CODEX_HOME to the
 * account dir over any passthrough value. Without an account the leader's CODEX_HOME never reaches the worker, so the Codex
 * default applies, unless OMC_TEAM_WORKER_ENV_PASSTHROUGH names CODEX_HOME: the pane shell then takes the leader's value
 * and a login rc may replace it. That home is not known from here, so nothing is guessed (see the callers).
 */
export function codexWorkerHome(env: NodeJS.ProcessEnv, cliHome: CliHome | undefined): CodexWorkerHome {
  if (cliHome) return { env: { ...env, ...cliHomeEnv(cliHome) } };
  const passthrough = (env.OMC_TEAM_WORKER_ENV_PASSTHROUGH ?? '').split(',').map((key) => key.trim().toUpperCase());
  if (passthrough.includes('CODEX_HOME')) {
    return { unknown: 'OMC_TEAM_WORKER_ENV_PASSTHROUGH names CODEX_HOME and the role has no account' };
  }
  return { env: { ...env, CODEX_HOME: undefined } };
}

/** The Codex policy of the worker's home. An unknown home is unreadable: no other home is read in its place. */
function probeCodexSettings(request: WorkerPermissionRequest, env: NodeJS.ProcessEnv): ProbeOutcome {
  const home = codexWorkerHome(env, request.cliHome);
  if ('unknown' in home) return { status: 'unreadable', reason: home.unknown };
  return probeCodexConfig(home.env.CODEX_HOME?.trim() || join(homedir(), '.codex'));
}

/** A TOML table header such as `[profiles.review]` or `[[mcp]]`, with an optional comment. */
const TOML_TABLE_HEADER = /^\[\[?[^[\]]+\]\]?\s*(#.*)?$/;

/** A key path (`key`, `a.b`, `"a"`, `'a'`) followed by `=`. */
const TOML_KEY_PATH = /^(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+))*\s*=/;

/** The first segment of a key path: the top-level key. Group 1 is a double-quoted key, 2 a literal one, 3 a bare one. */
const TOML_FIRST_KEY = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))/;

/** State of a value that continues onto the next line: an open array or inline table, or a multi-line string. */
interface TomlValueState {
  depth: number;
  multiline?: string;
}

/** Advances the value state over one line. Brackets inside strings do not count, and a comment ends the line. */
function advanceTomlValue(line: string, state: TomlValueState): void {
  let i = 0;
  while (i < line.length) {
    if (state.multiline !== undefined) {
      const end = line.indexOf(state.multiline, i);
      if (end === -1) return;
      i = end + 3;
      state.multiline = undefined;
      continue;
    }
    const ch = line[i]!;
    if (ch === '#') return;
    if (ch === '"' || ch === "'") {
      const triple = ch.repeat(3);
      if (line.startsWith(triple, i)) {
        state.multiline = triple;
        i += 3;
        continue;
      }
      let j = i + 1;
      while (j < line.length && line[j] !== ch) {
        if (ch === '"' && line[j] === '\\') j++;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (ch === '[' || ch === '{') state.depth++;
    else if (ch === ']' || ch === '}') state.depth--;
    i++;
  }
}

/**
 * Top-level keys of a TOML document, the keys before the first table header. A value may span lines (an array, an
 * inline table or a multi-line string), and its continuation lines are not read as keys. Returns undefined when a
 * line is neither a comment, a table header nor a `key = value` line.
 */
function readTopLevelTomlKeys(text: string): Set<string> | undefined {
  const keys = new Set<string>();
  const value: TomlValueState = { depth: 0 };
  let topLevel = true;
  for (const raw of text.split(/\r?\n/)) {
    if (value.depth > 0 || value.multiline !== undefined) {
      advanceTomlValue(raw, value);
      continue;
    }
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      if (!TOML_TABLE_HEADER.test(line)) return undefined;
      topLevel = false;
      continue;
    }
    const path = TOML_KEY_PATH.exec(line);
    if (path === null) return undefined;
    if (topLevel) {
      const first = TOML_FIRST_KEY.exec(line);
      const key = first?.[1] ?? first?.[2] ?? first?.[3];
      if (key !== undefined) keys.add(key);
    }
    advanceTomlValue(line.slice(path[0].length), value);
  }
  return keys;
}

/**
 * Reads the top-level keys of the Codex config.toml in `home`. Tables are skipped, so an approval key in a profile
 * table does not count, but a top-level `profile` selects one of those tables, so it counts as configured.
 */
function probeCodexConfig(home: string): ProbeOutcome {
  const file = join(home, 'config.toml');
  if (!existsSync(file)) return { status: 'unconfigured' };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { status: 'unreadable', reason: 'codex config.toml could not be read' };
  }
  const keys = readTopLevelTomlKeys(text);
  if (keys === undefined) return { status: 'unreadable', reason: 'codex config.toml has a line outside the key form' };
  for (const key of keys) {
    if (CODEX_POLICY_KEYS.has(key)) return { status: 'configured' };
  }
  return { status: 'unconfigured' };
}

/** Appends a permission note (an unreadable policy, or a Codex server that a read role cannot switch off) to the state root log. */
function logPermissionNote(request: WorkerPermissionRequest, reason: string): void {
  if (!request.stateRoot) return;
  mkdirSync(request.stateRoot, { recursive: true });
  appendFileSync(join(request.stateRoot, PERMISSION_PROBE_LOG), `${new Date().toISOString()} ${request.agentType} ${reason.slice(0, 200)}\n`);
}

/**
 * The `team.workerAllow` rules of the user config. The loader rejects the key in a project file, so the rules come
 * only from the user. A rule that starts with `-` is a flag, not a tool rule, and is dropped.
 */
function readWorkerAllow(cwd: string | undefined): string[] {
  const configured: unknown[] = loadConfig(cwd).team?.workerAllow ?? [];
  return configured
    .filter((rule): rule is string => typeof rule === 'string')
    .map((rule) => rule.trim())
    .filter((rule) => rule.length > 0 && !rule.startsWith('-'));
}
