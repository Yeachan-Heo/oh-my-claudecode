/**
 * The Claude Code driver of the phone: one background session, named after the phone, answers the calls through the
 * bridge commands. It is woken or started when a call comes, and reports why it cannot answer. It runs `claude` (the
 * starter) and reads the host list (`claude agents --json`); it knows nothing of which bridge access it runs with,
 * that comes in through deps.access.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteBatchSync, atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { readHostAgents, type HostAgent } from '../../coordinator/agents.js';
import { defaultManagedRoot, managedSettingsSources, valueAt } from '../../policy/evidence.js';
import {
  checkTrust,
  resumeBackgroundSession,
  runBackgroundCommand,
  settingsPathFor,
  startBackgroundSession,
  writeSettings,
  type BackgroundCommandResult,
} from '../../../scripts/lib/bg-session.mjs';
import { CLAUDE_MINIMUM, compareVersions } from '../setup.js';
import type { DriverContext, NotReadyReason, Readiness, SessionDriver } from '../session-driver.js';
import { bridgeCommandText } from './bridge-access.js';
import {
  buildSessionSettings,
  renderInstructions,
  SESSION_PERMISSION_MODE,
  type BridgeAccess,
  type SessionSettings,
} from '../session-settings.js';

/** The text `claude --bg` prints when the session folder is not trusted; it exits with 1. */
const TRUST_TEXT = 'Workspace not trusted';
/** A usage limit in the log of a blocked session. NIEPEWNE: the exact wording comes from a trial with a spent limit (P7). */
const LIMIT_TEXT = /usage limit|rate limit|limit reached/i;
/** An `agent-waiting` marker touched this recently means the session is waiting for the next turn. */
const FRESH_MS = 3_000;
/** How often the state is read while a session is awaited. */
const POLL_MS = 2_000;
const WAITING = 'agent-waiting';
const INCOMING = 'incoming';
/** The bridge file bridge.py writes during a call: the pid of the voice process. */
const CALL = 'call';
/** Managed settings that switch the hooks off, so the gate would not run. */
const MANAGED_SWITCHES = ['disableAllHooks', 'allowManagedHooksOnly'] as const;
const VERSION = /(\d+)\.(\d+)\.(\d+)/;

export interface ClaudeDriverDeps {
  /** The claude command. */
  starter: string;
  /** How the session reaches the bridge, for a context; the variant is chosen by the caller, not here. */
  access: (ctx: DriverContext) => BridgeAccess;
  /** Directory of the managed settings; the platform location when not given. */
  managedRoot?: string;
}

/** The state of the phone's session in run/: the short id of its newest copy, the settings file it started with, and the key of its context. */
interface SessionState {
  id?: string;
  settingsFile?: string;
  contextKey?: string;
}

/** Why a start did not give a waiting session: the trust refusal is exit 1 with its text; any other failure is start_failed. */
export function classifyStartFailure(output: string, status: number | null): NotReadyReason {
  return status === 1 && output.includes(TRUST_TEXT) ? 'untrusted' : 'start_failed';
}

/** Why a blocked session is blocked, from the text of its log: a usage limit or anything else. */
export function classifyBlocked(log: string): 'limit' | 'blocked' {
  return LIMIT_TEXT.test(log) ? 'limit' : 'blocked';
}

/** What a session is started with: the instruction, the access files, the settings and the effort. */
interface SessionContext {
  instructions: string;
  files: Record<string, string>;
  settings: SessionSettings;
  effort: string;
}

function contextOf(ctx: DriverContext, access: BridgeAccess): SessionContext {
  return {
    instructions: renderInstructions(ctx, access),
    files: access.files,
    settings: buildSessionSettings(ctx, access),
    effort: ctx.config.session.effort,
  };
}

/**
 * A SHA-256 of what a session is started with: the instruction, the access files by name, the settings (they hold the
 * absolute gate and node paths), the effort and the package version. The settings file's path is left out: a new name is made
 * on every start. Nothing else in the context changes between two calls.
 */
export function sessionContextKey(ctx: DriverContext, access: BridgeAccess): string {
  return keyOf(contextOf(ctx, access));
}

function keyOf({ instructions, files, settings, effort }: SessionContext): string {
  const sorted = Object.keys(files).sort().map((name) => [name, files[name]]);
  return createHash('sha256')
    .update(JSON.stringify({ version: getRuntimePackageVersion(), instructions, files: sorted, settings, effort }))
    .digest('hex');
}

/**
 * The managed setting that switches the phone's gate off, with the file that sets it: the highest managed source deciding.
 * Only the managed sources are read, so a broken user or project settings file does not stop the phone.
 */
function managedSwitchOf(managedRoot: string | undefined): { key: string; file: string } | null {
  const sources = managedSettingsSources(managedRoot ?? defaultManagedRoot());
  for (const key of MANAGED_SWITCHES) {
    const deciding = sources.find((source) => valueAt(source.data, [key]) !== undefined);
    if (deciding !== undefined && valueAt(deciding.data, [key]) === true) return { key, file: deciding.file };
  }
  return null;
}

/** True while the bridge's `call` file names a live process: a call is running on the session (as process.ts callActive does). */
function callRunning(ctx: DriverContext): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(join(ctx.bridgeDir, CALL), 'utf8').trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const READY: Readiness = { ok: true };

function fail(ctx: DriverContext, reason: NotReadyReason): Readiness {
  return { ok: false, reason, hint: hintOf(reason, ctx) };
}

function hintOf(reason: NotReadyReason, ctx: DriverContext): string {
  switch (reason) {
    case 'untrusted':
      return `The session folder is not trusted. Run: cd ${ctx.sessionDir} && claude, accept the trust question, then run setup again.`;
    case 'limit':
      return 'The Claude subscription limit is used up.';
    case 'blocked':
      return 'The session is blocked and does not answer. Check it at the computer.';
    case 'busy':
      return 'The session is busy and did not come back to the phone in time.';
    case 'start_failed':
      return 'The session did not start or did not wait in time.';
    case 'claude_too_old':
      return `Update Claude Code to ${CLAUDE_MINIMUM.join('.')} or newer.`;
  }
}

/** The directory of the phone's run state: a sibling of the session directory, as paths.ts lays it out. */
function runDirOf(ctx: DriverContext): string {
  return join(dirname(ctx.sessionDir), 'run');
}

function stateFileOf(ctx: DriverContext): string {
  return join(runDirOf(ctx), `${ctx.sessionName}.json`);
}

function readState(ctx: DriverContext): SessionState {
  try {
    return JSON.parse(readFileSync(stateFileOf(ctx), 'utf8')) as SessionState;
  } catch {
    return {};
  }
}

function saveState(ctx: DriverContext, patch: SessionState): void {
  mkdirSync(runDirOf(ctx), { recursive: true, mode: 0o700 });
  atomicWriteJsonSync(stateFileOf(ctx), { ...readState(ctx), ...patch });
}

/** Whether the session touched its marker within FRESH_MS: it is in `wait` now. */
function isFresh(ctx: DriverContext): boolean {
  try {
    return Date.now() - statSync(join(ctx.bridgeDir, WAITING)).mtimeMs <= FRESH_MS;
  } catch {
    return false;
  }
}

function waitPrompt(ctx: DriverContext): string {
  return `Return to the phone line and run ${bridgeCommandText(ctx.bridgeCommand)} wait.`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : 'unknown error';
}

/** The driver of the phone's session: it starts and wakes `claude --bg` with the given bridge access. */
export function createClaudeDriver(deps: ClaudeDriverDeps): SessionDriver {
  const { starter } = deps;

  const run = (ctx: DriverContext, argv: string[]): BackgroundCommandResult =>
    runBackgroundCommand({ starter, argv, cwd: ctx.sessionDir, env: ctx.env });
  const hostRows = (ctx: DriverContext): HostAgent[] => readHostAgents(starter, ctx.env);

  /** The phone's own session on the host: its name and the id of its newest copy (the one this driver saved last). */
  function phoneRow(ctx: DriverContext, rows: HostAgent[]): HostAgent | undefined {
    const { id } = readState(ctx);
    return id === undefined ? undefined : rows.find((row) => row.id === id && row.name === ctx.sessionName);
  }

  /** Writes the instruction and the access files into the session directory. A start writes its settings file; nothing else reads one. */
  function writeInstructions(ctx: DriverContext, context: SessionContext): void {
    mkdirSync(ctx.sessionDir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(join(ctx.sessionDir, 'CLAUDE.md'), context.instructions);
    atomicWriteBatchSync(
      Object.entries(context.files).map(([name, content]) => ({ path: join(ctx.sessionDir, name), content })),
    );
  }

  async function prepare(ctx: DriverContext): Promise<void> {
    writeInstructions(ctx, contextOf(ctx, deps.access(ctx)));
  }

  /** Whether the saved session was started with other settings than the context gives now, or its settings file is gone. */
  function outdated(ctx: DriverContext): boolean {
    const state = readState(ctx);
    return state.contextKey !== sessionContextKey(ctx, deps.access(ctx)) || state.settingsFile === undefined || !existsSync(state.settingsFile);
  }

  /** Stops the sessions named after the phone only; the copies included. Other sessions on the host are not touched. Their marker goes too: a start must not take it for its own. */
  function stopOwn(ctx: DriverContext): void {
    for (const row of hostRows(ctx)) {
      if (row.name !== ctx.sessionName || typeof row.id !== 'string') continue;
      const stopped = run(ctx, ['stop', row.id]);
      if (stopped.error || stopped.status !== 0) {
        throw new Error(`claude stop ${row.id} failed (${stopped.error ? stopped.error.message : `exit ${stopped.status}`})`);
      }
    }
    rmSync(join(ctx.bridgeDir, WAITING), { force: true });
    saveState(ctx, { id: undefined });
  }

  /** Waits up to `ms` for the session to be in wait. A blocked session ends the wait at once, with the reason in its log. */
  async function awaitWaiting(ctx: DriverContext, ms: number, timeout: NotReadyReason): Promise<Readiness> {
    const end = Date.now() + ms;
    for (;;) {
      if (isFresh(ctx)) return READY;
      if (phoneRow(ctx, hostRows(ctx))?.state === 'blocked') return blockedReadiness(ctx);
      const left = end - Date.now();
      if (left <= 0) return fail(ctx, timeout);
      await sleep(Math.min(POLL_MS, left));
    }
  }

  function blockedReadiness(ctx: DriverContext): Readiness {
    const { id } = readState(ctx);
    const log = id === undefined ? '' : run(ctx, ['logs', id]).output;
    return fail(ctx, classifyBlocked(log));
  }

  /** A new session under the phone's name, with the settings as they are now. Its id, settings file and context key are saved; it must wait within startMs. */
  async function startNew(ctx: DriverContext, waits: { liveMs: number; startMs: number }): Promise<Readiness> {
    const context = contextOf(ctx, deps.access(ctx));
    writeInstructions(ctx, context);
    const settingsFile = writeSettings(settingsPathFor({ dir: runDirOf(ctx), name: ctx.sessionName }), context.settings);
    const started = startBackgroundSession({
      starter,
      cwd: ctx.sessionDir,
      env: ctx.env,
      name: ctx.sessionName,
      prompt: waitPrompt(ctx),
      settingsFile,
      permissionMode: SESSION_PERMISSION_MODE,
      effort: context.effort,
    });
    if (started.error || started.status !== 0 || started.id === null) {
      return fail(ctx, classifyStartFailure(started.output, started.status));
    }
    // Once the new session has started, the previous settings file goes: the saved state names the new one, and the stopped session does not read the old one.
    const previous = readState(ctx).settingsFile;
    saveState(ctx, { id: started.id, settingsFile, contextKey: keyOf(context) });
    if (previous !== undefined && previous !== settingsFile) rmSync(previous, { force: true });
    return awaitWaiting(ctx, waits.startMs, 'start_failed');
  }

  /** A finished session gets a new turn through its full id, with the settings file it started with; the id of the copy it answers with is saved. */
  async function wake(ctx: DriverContext, row: HostAgent, waits: { liveMs: number; startMs: number }): Promise<Readiness> {
    const state = readState(ctx);
    const sent = typeof row.sessionId === 'string'
      ? resumeBackgroundSession({
          starter,
          cwd: ctx.sessionDir,
          env: ctx.env,
          sessionId: row.sessionId,
          prompt: waitPrompt(ctx),
          settingsFile: state.settingsFile,
        })
      : null;
    // A failed resume starts one new session, but never while a call runs on the session. The phone's own sessions are stopped first, so two never wait on one bridge.
    if (sent === null || sent.error || sent.status !== 0) {
      if (callRunning(ctx)) return fail(ctx, 'start_failed');
      stopOwn(ctx);
      return startNew(ctx, waits);
    }
    saveState(ctx, { id: sent.id ?? state.id });
    return awaitWaiting(ctx, waits.startMs, 'start_failed');
  }

  /** The readiness steps in order: version, trust, the managed switch, settings out of date, a fresh marker, then the state of the session. */
  async function ready(ctx: DriverContext, waits: { liveMs: number; startMs: number }): Promise<Readiness> {
    const version = run(ctx, ['--version']);
    const found = VERSION.exec(version.output);
    if (version.error || version.status !== 0 || found === null) return fail(ctx, 'start_failed');
    if (compareVersions(found.slice(1, 4).map(Number), CLAUDE_MINIMUM) < 0) return fail(ctx, 'claude_too_old');
    if (checkTrust(ctx.sessionDir, ctx.env).verdict === 'untrusted') return fail(ctx, 'untrusted');
    const switched = managedSwitchOf(deps.managedRoot);
    if (switched !== null) {
      return {
        ok: false,
        reason: 'start_failed',
        hint: `Managed settings in ${switched.file} set ${switched.key}, which switches the phone's gate off. Remove ${switched.key} from that file, or ask whoever manages it, then try again.`,
      };
    }
    // A session started with other settings is replaced, unless a call runs on it. The host lists a session in wait as working,
    // so a fresh marker, not the row, tells whether a working session can be replaced without dropping a turn.
    const stale = outdated(ctx) && !callRunning(ctx);
    if (!stale && isFresh(ctx)) return READY;

    const row = phoneRow(ctx, hostRows(ctx));
    if (stale && (isFresh(ctx) || row?.state !== 'working')) {
      stopOwn(ctx);
      return startNew(ctx, waits);
    }
    if (row?.state === 'blocked') return blockedReadiness(ctx);
    if (row?.state === 'working') {
      mkdirSync(ctx.bridgeDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(ctx.bridgeDir, INCOMING), '');
      return awaitWaiting(ctx, waits.liveMs, 'busy');
    }
    if (row !== undefined) return wake(ctx, row, waits);
    return startNew(ctx, waits);
  }

  return {
    prepare,
    async ensureWaiting(ctx, waits) {
      try {
        return await ready(ctx, waits);
      } catch (error) {
        return { ok: false, reason: 'start_failed', hint: `The session could not be checked: ${errorText(error)}` };
      }
    },
    async status(ctx) {
      if (isFresh(ctx)) return 'waiting';
      const row = phoneRow(ctx, hostRows(ctx));
      if (row?.state === 'blocked') return 'blocked';
      if (row?.state === 'working') return 'working';
      return 'absent';
    },
    /** Stops the sessions named after the phone only; the copies included. Other sessions on the host are not touched. */
    async stop(ctx) {
      stopOwn(ctx);
    },
  };
}
