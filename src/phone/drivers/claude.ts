/**
 * The Claude Code driver of the phone: one background session, named after the phone, answers the calls through the
 * bridge commands. It is woken or started when a call comes, and reports why it cannot answer. It runs `claude` (the
 * starter) and reads the host list (`claude agents --json`); it knows nothing of which bridge access it runs with,
 * that comes in through deps.access.
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteBatchSync, atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { readHostAgents, type HostAgent } from '../../coordinator/agents.js';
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
const VERSION = /(\d+)\.(\d+)\.(\d+)/;

export interface ClaudeDriverDeps {
  /** The claude command. */
  starter: string;
  /** How the session reaches the bridge, for a context; the variant is chosen by the caller, not here. */
  access: (ctx: DriverContext) => BridgeAccess;
}

/** The state of the phone's session in run/: the short id of its newest copy and the settings file it starts with. */
interface SessionState {
  id?: string;
  settingsFile?: string;
}

/** Why a start did not give a waiting session: the trust refusal is exit 1 with its text; any other failure is start_failed. */
export function classifyStartFailure(output: string, status: number | null): NotReadyReason {
  return status === 1 && output.includes(TRUST_TEXT) ? 'untrusted' : 'start_failed';
}

/** Why a blocked session is blocked, from the text of its log: a usage limit or anything else. */
export function classifyBlocked(log: string): 'limit' | 'blocked' {
  return LIMIT_TEXT.test(log) ? 'limit' : 'blocked';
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

  /** Writes the instruction, the access files and the settings file of the session; the settings file is saved in run/. */
  async function prepare(ctx: DriverContext): Promise<void> {
    const access = deps.access(ctx);
    mkdirSync(ctx.sessionDir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(join(ctx.sessionDir, 'CLAUDE.md'), renderInstructions(ctx, access));
    atomicWriteBatchSync(
      Object.entries(access.files).map(([name, content]) => ({ path: join(ctx.sessionDir, name), content })),
    );
    const settingsFile = writeSettings(
      settingsPathFor({ dir: runDirOf(ctx), name: ctx.sessionName }),
      buildSessionSettings(ctx, access),
    );
    saveState(ctx, { settingsFile });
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

  /** A new session under the phone's name, with the settings as they are now. Its id is saved; it must wait within startMs. */
  async function startNew(ctx: DriverContext, waits: { liveMs: number; startMs: number }): Promise<Readiness> {
    await prepare(ctx);
    const started = startBackgroundSession({
      starter,
      cwd: ctx.sessionDir,
      env: ctx.env,
      name: ctx.sessionName,
      prompt: waitPrompt(ctx),
      settingsFile: readState(ctx).settingsFile,
      permissionMode: SESSION_PERMISSION_MODE,
      effort: ctx.config.session.effort,
    });
    if (started.error || started.status !== 0 || started.id === null) {
      return fail(ctx, classifyStartFailure(started.output, started.status));
    }
    saveState(ctx, { id: started.id });
    return awaitWaiting(ctx, waits.startMs, 'start_failed');
  }

  /** A finished session gets a new turn through its full id; the id of the copy it answers with is saved. */
  async function wake(ctx: DriverContext, row: HostAgent, waits: { liveMs: number; startMs: number }): Promise<Readiness> {
    // The woken session keeps the settings it started with; only a session without a settings file gets new ones.
    if (readState(ctx).settingsFile === undefined) await prepare(ctx);
    const state = readState(ctx);
    if (typeof row.sessionId !== 'string') return fail(ctx, 'start_failed');
    const sent = resumeBackgroundSession({
      starter,
      cwd: ctx.sessionDir,
      env: ctx.env,
      sessionId: row.sessionId,
      prompt: waitPrompt(ctx),
      settingsFile: state.settingsFile,
    });
    if (sent.error || sent.status !== 0) return fail(ctx, 'start_failed');
    saveState(ctx, { id: sent.id ?? state.id });
    return awaitWaiting(ctx, waits.startMs, 'start_failed');
  }

  /** The readiness steps in order: version, trust, a fresh marker, then the state of the session. */
  async function ready(ctx: DriverContext, waits: { liveMs: number; startMs: number }): Promise<Readiness> {
    const version = run(ctx, ['--version']);
    const found = VERSION.exec(version.output);
    if (version.error || version.status !== 0 || found === null) return fail(ctx, 'start_failed');
    if (compareVersions(found.slice(1, 4).map(Number), CLAUDE_MINIMUM) < 0) return fail(ctx, 'claude_too_old');
    if (checkTrust(ctx.sessionDir, ctx.env).verdict === 'untrusted') return fail(ctx, 'untrusted');
    if (isFresh(ctx)) return READY;

    const row = phoneRow(ctx, hostRows(ctx));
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
      for (const row of hostRows(ctx)) {
        if (row.name !== ctx.sessionName || typeof row.id !== 'string') continue;
        const stopped = run(ctx, ['stop', row.id]);
        if (stopped.error || stopped.status !== 0) {
          throw new Error(`claude stop ${row.id} failed (${stopped.error ? stopped.error.message : `exit ${stopped.status}`})`);
        }
      }
      saveState(ctx, { id: undefined });
    },
  };
}
