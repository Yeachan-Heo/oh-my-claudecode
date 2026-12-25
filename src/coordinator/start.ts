import { existsSync, realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { delimiter, isAbsolute, resolve, sep } from 'node:path';
import { checkTrust, runBackgroundCommand, settingsPathFor, startBackgroundSession, writeSettings } from '../../scripts/lib/bg-session.mjs';
import { countSessions, poolEnabled, sessionLimit } from '../../scripts/lib/jev-pool.mjs';
import { loadConfig } from '../config/loader.js';
import { CoordinatorError, refuseOptionLike } from './envelope.js';
import { findEntry, readRegistry, updateRegistry, type RegistryEntry } from './registry.js';
import { settingsDir } from './paths.js';
import { coordinatedSessionHooks } from './gates.js';

/**
 * Start and stop of background sessions on behalf of an external controller. The checks run in this order, and each
 * refusal is a stable code: the prompt, the permission mode, the root, the directory, the trust, the profile, the
 * idempotency key, the pool ceiling. Only then the session starts.
 */

export const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * A pending start (the entry written before `claude --bg` runs) older than this is a start whose process died during the
 * spawn: the spawn timeout is 120 s, the margin covers the rest. A retry with its idempotency key replaces it.
 */
const PENDING_CLAIM_MS = 150_000;

export interface StartArgs {
  cwd?: unknown;
  prompt?: unknown;
  name?: unknown;
  model?: unknown;
  profile?: unknown;
  permission_mode?: unknown;
  deny_instead_of_prompting?: unknown;
  idempotency_key?: unknown;
  worktree?: unknown;
}

export interface StartedSession {
  key: string;
  id: string;
  name: string;
  cwd: string;
  profile: string | null;
  settingsPath: string;
  /** True when the idempotency key named a session that was already started: nothing was started now. */
  replayed: boolean;
}

const starterOf = (env: NodeJS.ProcessEnv): string => env.OMC_JEV_SESSION_STARTER?.trim() || 'claude';

// The variables that pick the global state root. The session's hooks compute that root from their own environment, so the
// root this server reads must reach them.
const STATE_ROOT_ENV = ['OMC_HOME', 'XDG_STATE_HOME'] as const;

function stateRootEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const carried: Record<string, string> = {};
  for (const key of STATE_ROOT_ENV) {
    const value = env[key];
    if (value !== undefined && value !== '') carried[key] = value;
  }
  return carried;
}

/** The roots a directory may start in: OMC_COORDINATOR_MCP_ROOTS, separated like PATH. Empty means no directory is allowed. */
export function allowedRoots(env: NodeJS.ProcessEnv): string[] {
  return String(env.OMC_COORDINATOR_MCP_ROOTS ?? '')
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '' && isAbsolute(entry))
    .map((entry) => realpathOrSelf(entry));
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function assertUnderRoots(cwd: string, env: NodeJS.ProcessEnv): void {
  const roots = allowedRoots(env);
  // An empty cwd names no directory; resolving it would name the process directory instead.
  const real = cwd === '' ? null : realpathOrSelf(cwd);
  if (real === null || !roots.some((root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) {
    throw new CoordinatorError('root_not_allowed', `${cwd} is outside OMC_COORDINATOR_MCP_ROOTS`);
  }
}

/** worktree: true starts in a generated worktree, a non-empty string names it, anything else is no worktree. */
function worktreeArg(value: unknown): string | true | undefined {
  if (value === true) return true;
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function requireText(value: unknown, code: string, message: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw new CoordinatorError(code, message);
  return value;
}

function poolCeilingReached(env: NodeJS.ProcessEnv): { limit: number; sessions: number } | null {
  if (!poolEnabled(env)) return null;
  const limit = sessionLimit(env);
  if (limit <= 0) return null;
  // Counted with the same claude command as the sessions the coordinator starts, unless the pool names its own counter.
  const counterEnv = env.OMC_JEV_POOL_SESSION_COUNTER ? env : { ...env, OMC_JEV_POOL_SESSION_COUNTER: `${starterOf(env)} agents --json` };
  const counted = countSessions({ env: counterEnv }) as { sessions?: number; error?: string };
  if (counted.error !== undefined || counted.sessions === undefined) return null; // a counter read error never refuses
  return counted.sessions >= limit ? { limit, sessions: counted.sessions } : null;
}

/** The profile's main model, or a refusal when the profile does not exist. */
function profileMain(profile: string, cwd: string): string | undefined {
  const profiles = (loadConfig(cwd) as { modelProfiles?: Record<string, { main?: string }> }).modelProfiles ?? {};
  if (!Object.prototype.hasOwnProperty.call(profiles, profile)) {
    throw new CoordinatorError('profile_not_found', `no model profile named ${profile}`);
  }
  return profiles[profile].main;
}

function isStalePending(entry: RegistryEntry): boolean {
  return entry.id === null && Date.parse(entry.createdAt) < Date.now() - PENDING_CLAIM_MS;
}

/** The permissions of a settings file: the mode, which a resume keeps (its argv has no mode flag), and the deny choice. */
function permissionsOf(mode: string | undefined, deny: boolean): Record<string, unknown> | undefined {
  const body: Record<string, unknown> = {};
  if (mode !== undefined) body.defaultMode = mode;
  if (deny) body.denyInsteadOfPrompting = true;
  return Object.keys(body).length > 0 ? body : undefined;
}

export async function startSession(args: StartArgs, env: NodeJS.ProcessEnv): Promise<StartedSession> {
  const prompt = requireText(args.prompt, 'prompt_required', 'prompt is required');
  refuseOptionLike(prompt, 'prompt');
  refuseOptionLike(args.name, 'name');
  refuseOptionLike(args.model, 'model');
  refuseOptionLike(args.worktree, 'worktree');
  const permissionMode = args.permission_mode === undefined ? undefined : String(args.permission_mode);
  if (permissionMode !== undefined && !(PERMISSION_MODES as readonly string[]).includes(permissionMode)) {
    throw new CoordinatorError('permission_mode_not_allowed', `permission_mode ${permissionMode} is not allowed; use one of ${PERMISSION_MODES.join(', ')}`);
  }
  const cwd = resolve(requireText(args.cwd, 'cwd_required', 'cwd is required'));
  if (!isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) {
    throw new CoordinatorError('cwd_not_found', `${cwd} is not a directory`);
  }
  assertUnderRoots(cwd, env);
  const trust = checkTrust(cwd, env);
  if (trust.verdict === 'untrusted') {
    throw new CoordinatorError('workspace_not_trusted', `${cwd} is not trusted by Claude Code; run claude once in it and accept the trust`);
  }
  const profile = args.profile === undefined || args.profile === '' ? null : requireText(args.profile, 'profile_required', 'profile must be a name');
  const profileModel = profile ? profileMain(profile, cwd) : undefined;
  const model = typeof args.model === 'string' && args.model.trim() !== '' ? args.model : profileModel;
  const idempotencyKey = typeof args.idempotency_key === 'string' && args.idempotency_key !== '' ? args.idempotency_key : null;

  // The pool count runs a claude command, so it runs before the registry lock is taken, not inside it.
  const replayable = idempotencyKey !== null && readRegistry().some((entry) => entry.idempotencyKey === idempotencyKey && !isStalePending(entry));
  const ceiling = replayable ? null : poolCeilingReached(env);

  // A repeated call with the same idempotency key returns the session it started, without a second start.
  const claim = updateRegistry((stored): { entries: RegistryEntry[]; value: { existing: RegistryEntry | null; pending: RegistryEntry | null } } => {
    let entries = stored;
    if (idempotencyKey) {
      const existing = entries.find((entry) => entry.idempotencyKey === idempotencyKey);
      if (existing && !isStalePending(existing)) return { entries, value: { existing, pending: null } };
      if (existing) entries = entries.filter((entry) => entry !== existing);
    }
    if (ceiling) throw new CoordinatorError('session_limit', `the session pool is full (${ceiling.sessions}/${ceiling.limit})`);
    const now = new Date().toISOString();
    const pending: RegistryEntry = {
      key: randomUUID(), id: null, sessionId: null, settingsPath: null, cwd, idempotencyKey, name: '', profile, registered: false, forked: false, createdAt: now, updatedAt: now,
    };
    return { entries: [...entries, pending], value: { existing: null, pending } };
  });
  if (claim.existing) return { ...toStarted(claim.existing), replayed: true };
  const pending = claim.pending as RegistryEntry;
  const name = typeof args.name === 'string' && args.name.trim() !== '' ? args.name : `coordinator-${pending.key.slice(0, 8)}`;
  const settingsFile = settingsPathFor({ dir: settingsDir(), name: pending.key });
  let hostId: string | null = null;
  try {
    writeSettings(settingsFile, {
      role: 'worker',
      coordinator: String(process.pid),
      extraEnv: {
        OMC_COORDINATOR_SESSION_KEY: pending.key,
        ...stateRootEnv(env),
        ...(profile ? { OMC_MODEL_PROFILE: profile } : {}),
      },
      hooks: coordinatedSessionHooks(),
      model,
      permissions: permissionsOf(permissionMode, args.deny_instead_of_prompting === true),
    });
    const started = startBackgroundSession({
      starter: starterOf(env),
      cwd,
      env,
      name,
      prompt,
      settingsFile,
      permissionMode,
      model,
      worktree: worktreeArg(args.worktree),
    });
    if (started.error || started.status !== 0) {
      throw new CoordinatorError('start_failed', `claude --bg failed (${started.error ? started.error.message : `exit ${started.status}`}): ${started.output.trim().slice(0, 300)}`);
    }
    if (!started.id) throw new CoordinatorError('start_failed', 'claude --bg printed no backgrounded line');
    hostId = started.id;
    const id = started.id;
    try {
      updateRegistry((entries) => ({
        entries: entries.map((entry) => (entry.key === pending.key ? { ...entry, id, name, settingsPath: settingsFile, updatedAt: new Date().toISOString() } : entry)),
        value: undefined,
      }));
    } catch (error) {
      // The host has the session already. The pending row stays, so the id is not lost silently: the error names it.
      throw new CoordinatorError('registry_busy', `session ${id} started but the registry did not record it; stop it with claude stop ${id} (${error instanceof Error ? error.message : String(error)})`);
    }
    return { key: pending.key, id, name, cwd, profile, settingsPath: settingsFile, replayed: false };
  } catch (error) {
    // Only a start that produced no host id is removed. The removal is best effort: the original error is the one to report.
    if (hostId === null) {
      try {
        updateRegistry((entries) => ({ entries: entries.filter((entry) => entry.key !== pending.key), value: undefined }));
      } catch {
        // the pending row is left for the stale-claim rule to replace
      }
    }
    throw error;
  }
}

function toStarted(entry: RegistryEntry): Omit<StartedSession, 'replayed'> {
  if (!entry.id) throw new CoordinatorError('start_pending', 'a session with this idempotency key is still starting');
  return { key: entry.key, id: entry.id, name: entry.name, cwd: entry.cwd, profile: entry.profile, settingsPath: entry.settingsPath ?? '' };
}

export function stopSession(session: string, env: NodeJS.ProcessEnv): { stopped: true; id: string; key: string } {
  const entry = findEntry(readRegistry(), session);
  if (!entry) throw new CoordinatorError('session_not_found', `no registered session ${session}`);
  if (!entry.id) throw new CoordinatorError('session_id_pending', 'the session has no short id yet');
  const result = runBackgroundCommand({ starter: starterOf(env), argv: ['stop', entry.id], cwd: entry.cwd, env });
  if (result.error || result.status !== 0) {
    throw new CoordinatorError('stop_failed', `claude stop ${entry.id} failed (${result.error ? result.error.message : `exit ${result.status}`})`);
  }
  return { stopped: true, id: entry.id, key: entry.key };
}
