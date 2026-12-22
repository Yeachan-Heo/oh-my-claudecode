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
import { loadConfig } from '../config/loader.js';
import { listAgentNames, parseDisallowedTools } from '../agents/utils.js';
import { collectEvidence, settingValues, type EvidenceOptions } from '../policy/evidence.js';
import { resolveOmcCliPrefix } from '../utils/omc-cli-rendering.js';
import {
  CLAUDE_EMPTY_MCP_CONFIG,
  CODEX_FEATURE_ARGS,
  claudeRestrictArgs,
  codexRestrictArgs,
  restrictedSurfaceEnabled,
} from '../../scripts/lib/restricted-surface.mjs';
import { CONTRACT_ROLES } from './cli-worker-contract.js';
import { cliHomeEnv } from './stage-router.js';
import type { CliHome } from '../shared/types.js';
import type { CliAgentType } from './model-contract.js';

export type WorkerPermissionSwitch = 'bypass' | 'guarded' | 'probe';

export interface WorkerPermissionRequest {
  agentType: CliAgentType;
  role?: string;
  cwd?: string;
  stateRoot?: string;
  outputFile?: string;
  /** The account home the worker starts Codex with; without it the worker reads the Codex default home. */
  cliHome?: CliHome;
  env?: NodeJS.ProcessEnv;
  omcAvailable?: boolean;
  /** Where the probe reads the Claude Code settings from; the defaults are the platform and config directory locations. */
  evidence?: EvidenceOptions;
}

/** `bypass` keeps the provider's bypass flag. `profile` and `native` drop it and launch with `flags`. */
export interface WorkerPermission {
  mode: 'bypass' | 'profile' | 'native';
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

/** The CLI name that `resolveOmcCliPrefix` returns when the `omc` binary is the team API command. */
const OMC_CLI_BINARY = 'omc';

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
    return { mode: 'bypass', flags: [], reason: 'provider bypass (OMC_TEAM_WORKER_PERMISSIONS is unset, bypass, or the provider has no profile)' };
  }
  if (switchValue === 'probe') return probeProfile(request, env);
  return guardedProfile(request, env);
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
      flags: ['-s', 'workspace-write', '-a', 'never', ...addDir, ...(restricted?.args ?? [])],
      reason: 'guarded codex worker: workspace-write, approval never asked',
    };
  }
  const prefix = resolveOmcCliPrefix({ env, omcAvailable: request.omcAvailable });
  if (readOnly) {
    if (prefix === OMC_CLI_BINARY) return readOnlyClaudeProfile(request, addDir, env);
    // Without omc on the PATH the team API runs through the plugin bridge, which the read profile does not allow.
  }
  const allowed = [`Bash(${prefix} team api:*)`, ...readWorkerAllow(request.cwd)];
  return {
    mode: 'profile',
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

function readOnlyClaudeProfile(request: WorkerPermissionRequest, addDir: string[], env: NodeJS.ProcessEnv): WorkerPermission {
  const allowed = ['Read', 'Grep', 'Glob', `Bash(${OMC_CLI_BINARY} team api:*)`];
  // A contract role writes its verdict to one file and may edit that file only.
  if (request.outputFile && (CONTRACT_ROLES as ReadonlySet<string>).has(request.role ?? '')) {
    allowed.push(`Edit(/${resolve(request.outputFile)})`);
  }
  const restrict = restrictedSurfaceEnabled(env, true) ? claudeRestrictArgs(claudeMcpConfigArg(request)) : [];
  return {
    mode: 'profile',
    flags: ['--permission-mode', 'dontAsk', ...restrict, '--allowedTools', ...allowed, ...addDir],
    reason: 'read profile claude worker: dontAsk, read tools and team api only',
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
  const outcome = request.agentType === 'claude' ? probeClaudeSettings(request) : probeCodexConfig(env, request.cliHome);
  if (outcome.status === 'unreadable') {
    logPermissionNote(request, outcome.reason);
    return {
      mode: 'native',
      flags: nativeFlags(request, env),
      reason: `permission policy unreadable (${outcome.reason}): no bypass, host mode kept`,
    };
  }
  if (outcome.status === 'configured') {
    return {
      mode: 'native',
      flags: nativeFlags(request, env),
      reason: 'permission policy configured: no bypass, host mode kept',
    };
  }
  return { mode: 'bypass', flags: [], reason: 'no permission policy configured: provider bypass' };
}

/**
 * Flags of a native launch. The host mode stays, so the flags only deny prompts and let a Claude worker reach the
 * team API and its state root. Codex gets no flag: its approval policy is the host's.
 */
function nativeFlags(request: WorkerPermissionRequest, env: NodeJS.ProcessEnv): string[] {
  if (request.agentType !== 'claude') return [];
  const prefix = resolveOmcCliPrefix({ env, omcAvailable: request.omcAvailable });
  const addDir = request.stateRoot ? ['--add-dir', request.stateRoot] : [];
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

/** A TOML table header such as `[profiles.review]` or `[[mcp]]`, with an optional comment. */
const TOML_TABLE_HEADER = /^\[\[?[^[\]]+\]\]?\s*(#.*)?$/;

/**
 * Reads the top-level keys of the `config.toml` of the worker's Codex home (codexWorkerHome). Tables are skipped, so an
 * approval key in a profile table does not count, but a top-level `profile` selects one of those tables, so it counts as
 * configured. A line that is neither a comment, a table header nor a `key = value` line makes the file unreadable here.
 * A home that cannot be told is unreadable too.
 */
function probeCodexConfig(env: NodeJS.ProcessEnv, cliHome: CliHome | undefined): ProbeOutcome {
  const worker = codexWorkerHome(env, cliHome);
  if ('unknown' in worker) return { status: 'unreadable', reason: worker.unknown };
  const home = worker.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  const file = join(home, 'config.toml');
  if (!existsSync(file)) return { status: 'unconfigured' };
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return { status: 'unreadable', reason: 'codex config.toml could not be read' };
  }
  let topLevel = true;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      // Any other line that starts with `[` is an item of a multi-line array; it is not read past, so a key after it is not missed.
      if (!TOML_TABLE_HEADER.test(line)) return { status: 'unreadable', reason: 'codex config.toml has a line outside the key form' };
      topLevel = false;
      continue;
    }
    if (!topLevel) continue;
    const key = /^([A-Za-z0-9_-]+)\s*=/.exec(line)?.[1];
    if (key === undefined) return { status: 'unreadable', reason: 'codex config.toml has a line outside the key form' };
    if (key === 'approval_policy' || key === 'sandbox_mode' || key === 'profile') return { status: 'configured' };
  }
  return { status: 'unconfigured' };
}

/** Appends a permission note (an unreadable policy, or a Codex server that a read role cannot switch off) to the state root log. */
function logPermissionNote(request: WorkerPermissionRequest, reason: string): void {
  if (!request.stateRoot) return;
  mkdirSync(request.stateRoot, { recursive: true });
  appendFileSync(join(request.stateRoot, PERMISSION_PROBE_LOG), `${new Date().toISOString()} ${request.agentType} ${reason.slice(0, 200)}\n`);
}

function readWorkerAllow(cwd: string | undefined): string[] {
  const configured: unknown[] = loadConfig(cwd).team?.workerAllow ?? [];
  return configured
    .filter((rule): rule is string => typeof rule === 'string')
    .map((rule) => rule.trim())
    .filter((rule) => rule.length > 0);
}
