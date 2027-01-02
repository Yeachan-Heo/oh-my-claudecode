// src/team/tmux-session.ts

/**
 * Tmux Session Management for MCP Team Bridge
 *
 * Create, kill, list, and manage tmux sessions for MCP worker bridge daemons.
 * Sessions are named "omc-team-{teamName}-{workerName}".
 */

import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "fs";
import { createHash, randomUUID } from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import { join, basename, dirname, isAbsolute, win32 } from "path";
import { tmpdir } from "os";
import { CLI_HOME_VARIABLE_BY_PROVIDER } from "../shared/types.js";
import { loadConfig } from "../config/loader.js";
import { sanitizeName, validateTeamName } from "./team-name.js";
import { readWindowsProcessRecords } from "../platform/windows-process-table.js";
import { hasProcessEnded } from "../platform/process-utils.js";
import {
  captureHerdrWorkerPane,
  ensureHerdrServer,
  herdrClosePane,
  herdrCloseWorkspace,
  herdrCreateTeamWorkspace,
  herdrCreateWorkerTab,
  herdrPaneWorkspaceMembership,
  herdrRunPaneCommand,
  herdrSendKey,
  herdrSendPrompt,
  herdrWorkspaceIdFromPaneId,
  herdrWorkspaceIdFromSessionTarget,
  isHerdrWorkerAlive,
  type HerdrExecOptions,
} from "./herdr-session.js";
import {
  tmuxExec,
  tmuxExecAsync,
  tmuxShell,
  tmuxCmdAsync,
} from "../cli/tmux-utils.js";
import {
  cmuxCaptureSurface,
  cmuxExecAsync,
  cmuxSendSurface,
  cmuxSendSurfaceKey,
} from "./cmux.js";
import type {
  MailboxNotificationTarget,
  MailboxTargetOwnership,
} from "./mailbox-notification-guard.js";
import type { CliAgentType } from "./model-contract.js";
import {
  isValidTeamInstanceId,
  isValidTmuxServerIdentity,
  type TeamInstanceId,
  type TmuxServerIdentity,
} from "./types.js";
import {
  currentStrictProcessStartIdentity,
  isValidStrictProcessStartIdentity,
  observeProcessIdentity,
  type ProcessIdentityObservation,
} from "./team-owner-epoch.js";
import { getNativeContainedFs } from "../graph/runtime/native-contained-fs.js";
import { ensureContainedFsAddon } from "../installer/contained-fs-addon.js";
import { getPackageDir } from "../utils/package-dir.js";
import {
  describeStartupReadyTimeout,
  resolveStartupReadyTimeoutMs,
} from "./ready-timeout.js";
import {
  detectPaneTrustPromptKind,
  paneHasActiveTask,
  paneHasStartupBanner,
  paneHasTrustPrompt,
  paneLooksReady,
  claudeDialogFocus,
  claudeResumeChoiceFocus,
  detectClaudeStartupDialog,
  paneShowsChoiceDialog,
  startupActivitySignal,
  type ClaudeStartupDialogKind,
  type PaneTrustPromptKind,
} from "./pane-readiness.js";
import {
  inputFieldHolds,
  inputFieldIsExactly,
  readPaneInputField,
  type PaneInputField,
} from "./pane-input-field.js";
import {
  PANE_INPUT_BUSY,
  readPaneInputRecord,
  withPaneInputLock,
  writePaneInputRecord,
  type PaneInputRecord,
} from "./pane-input-lock.js";

export { sanitizeName };

export {
  detectPaneTrustPromptKind,
  paneHasActiveTask,
  paneHasTrustPrompt,
  paneLooksReady,
  type PaneTrustPromptKind,
};
import {
  awaitWorkerLaunchAcknowledgement,
  awaitWorkerLaunchProviderStarted,
  buildProviderEnvironment,
  cleanupWorkerLaunchTransport,
  isWorkerLaunchAttemptAccepted,
  isWorkerLaunchAttemptCurrent,
  materializeWorkerLaunchTransport,
  observeWorkerLaunchProvider,
  prepareWorkerLaunchAttempt,
  readWorkerLaunchBinaryAttestationFailure,
  retireAndCleanupCurrentWorkerLaunchAttempt,
  revokeWorkerLaunchAttempt,
  type WorkerLaunchAttempt,
  type WorkerLaunchContext,
} from "./worker-launch-ack.js";
import type { WorkerBinaryAttestation } from "./binary-attestation.js";
import { resolveRuntimeCliPath } from "./runtime-owner-client.js";
import { isCorePane, isHerdrPaneId as _isHerdrPaneId } from "./pane-id.js";
import { coreCommand, createCoreWorkspace } from "./herdr-core.js";
import { readFencedPaneTree } from "./pane-tree-read.js";
import { paneTreeKillEnabled } from "./pane-tree-switch.js";
import { readProviderExitError } from "./provider-exit-errors.js";
import { mailRetryEnabled } from "./mailbox-reasons.js";
import {
  alertBlockedLeader,
  type LeaderBlockReason,
} from "./leader-wait-alert.js";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const execFileAsync = promisify(execFile);

const TMUX_SESSION_PREFIX = "omc-team";
const TMUX_LIVENESS_SERVER_RECHECK_ATTEMPTS = 3;
const TMUX_LIVENESS_SERVER_RECHECK_DELAY_MS = 20;
const CMUX_MEMBERSHIP_RETRY_ATTEMPTS = 20;
const CMUX_MEMBERSHIP_RETRY_INTERVAL_MS = 50;

export type TmuxServerIdentityObservation = "matching" | "dead" | "unknown";

export interface TmuxServerIdentityDependencies {
  tmuxQuery?: (
    args: string[],
    options?: { timeout?: number; stripTmux?: boolean },
  ) => Promise<{ stdout: string; stderr: string }>;
  processIdentity?: (pid: number) => string | null;
  processObservation?: (
    record: Pick<TmuxServerIdentity, "server_pid" | "process_started_at">,
  ) => ProcessIdentityObservation;
}

const defaultTmuxServerIdentityDependencies: Required<TmuxServerIdentityDependencies> =
  {
    tmuxQuery: (args, options) => tmuxCmdAsync(args, options),
    processIdentity: currentStrictProcessStartIdentity,
    processObservation: (record) =>
      observeProcessIdentity({
        pid: record.server_pid,
        process_started_at: record.process_started_at,
      }),
  };

function tmuxArgsForIdentity(
  identity: TmuxServerIdentity,
  args: string[],
): string[] {
  return ["-S", identity.socket_path, ...args];
}

/** Build the initial empty-server keepalive command queue. */
export function buildDetachedTmuxServerKeepaliveArgs(
  socketPath: string,
): string[] {
  if (!isAbsolute(socketPath) && !win32.isAbsolute(socketPath)) {
    throw new Error("tmux_private_socket_path_not_absolute");
  }
  return [
    "-S",
    socketPath,
    "start-server",
    ";",
    // Probe the empty target and arm expiry in the same queue, before
    // disabling exit-empty. A failed identity read needs no unguarded kill.
    ...(process.platform === "win32" ? [] : [
      "display-message", "-p", "#{pid}", ";",
      "run-shell", "-b", "-C", "-d", "15", "set-option -g exit-empty on", ";",
    ]),
    "set-option",
    "-g",
    "exit-empty",
    "off",
  ];
}

/** Where private tmux endpoints are created. */
export function privateTmuxSocketDirectory(): string {
  return process.platform === "darwin" || process.platform === "linux"
    ? "/tmp"
    : tmpdir();
}

/**
 * Keep private tmux endpoint names below Darwin's Unix-domain socket limit.
 * `/tmp` is deliberately used on Darwin/Linux instead of potentially long
 * TMPDIR values. The random suffix prevents a previous endpoint from being
 * mistaken for this invocation.
 */
export function buildPrivateTmuxSocketPath(): string {
  const socketDirectory = privateTmuxSocketDirectory();
  const socketPath = join(
    socketDirectory,
    `o-${process.pid.toString(36)}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}.sock`,
  );
  // Darwin's sockaddr_un path budget is 104 bytes including the terminator.
  // Keep a hard byte bound rather than relying on JavaScript code-unit length.
  if (Buffer.byteLength(socketPath, "utf8") >= 104) {
    throw new Error("tmux_private_socket_path_too_long");
  }
  return socketPath;
}

/**
 * Escape `#` in a value that tmux format-expands itself (for example the
 * `-c` start directory of new-window, split-window and new-session, or the
 * `-T` title of select-pane). Literal arguments are not format-expanded and must not be escaped.
 */
export function tmuxFormatEscape(value: string): string {
  return value.replace(/#/g, "##");
}

/**
 * @internal Exported for testing only.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Quote a string for PowerShell invocation using single-quoted literals.
 * Single quotes in PowerShell prevent variable expansion and subexpression evaluation.
 * Literal apostrophes are escaped by doubling them.
 * @internal Exported for testing only.
 */
export function powershellQuote(value: string): string {
  // PowerShell single-quoted strings: apostrophes must be doubled
  const escaped = value.replace(/'/g, "''");
  return `'${escaped}'`;
}

interface TmuxServerGuardRuntime {
  nodePath: string;
  runtimePath: string;
}

/**
 * Resolve the already-built runtime guard before touching a private tmux
 * endpoint.  The guard is executed from a tmux server shell, so neither PATH
 * lookup nor an unbundled TypeScript entrypoint is acceptable here.
 */
function resolveTmuxServerGuardRuntime(): TmuxServerGuardRuntime {
  let runtimePath: string;
  try {
    runtimePath = resolveRuntimeCliPath();
  } catch {
    throw new Error("tmux_server_guard_runtime_path_unavailable");
  }
  if (
    (!isAbsolute(runtimePath) && !win32.isAbsolute(runtimePath)) ||
    !isRegularFile(runtimePath)
  ) {
    throw new Error("tmux_server_guard_runtime_path_unavailable");
  }

  const nodePath = process.execPath;
  if (
    (!isAbsolute(nodePath) && !win32.isAbsolute(nodePath)) ||
    !isRegularFile(nodePath)
  ) {
    throw new Error("tmux_server_guard_node_path_unavailable");
  }
  return { nodePath, runtimePath };
}

function isRegularFile(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function tmuxCommandString(args: string[]): string {
  return args.map((arg) => shellQuote(arg)).join(" ");
}

function parseExactPositivePid(value: string): number | null {
  const trimmed = value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const pid = Number(trimmed);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function parseTmuxServerFields(
  output: string,
): { socketPath: string; pid: number } | null {
  const lines = output.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length !== 1) return null;
  const fields = lines[0]!.split("\t");
  if (fields.length !== 2) return null;
  const socketPath = fields[0]!;
  const pid = parseExactPositivePid(fields[1]!);
  if (
    !socketPath ||
    !isValidTmuxServerIdentity({
      socket_path: socketPath,
      server_pid: pid ?? 0,
      process_started_at: "probe",
    })
  )
    return null;
  return { socketPath, pid: pid! };
}

function buildTmuxServerIdentity(
  socketPath: string,
  pid: number,
  processIdentity: (pid: number) => string | null,
): TmuxServerIdentity | null {
  const processStartedAt = processIdentity(pid);
  if (!processStartedAt || !isValidStrictProcessStartIdentity(processStartedAt))
    return null;
  if (process.platform === "win32") {
    try {
      process.kill(pid, 0);
    } catch {
      return null;
    }
  }
  const identity: TmuxServerIdentity = {
    socket_path: socketPath,
    server_pid: pid,
    process_started_at: processStartedAt,
  };
  return isValidTmuxServerIdentity(identity) ? identity : null;
}

function parseTmuxCreationRecord(
  output: string,
  resourceFields: 3 | 4 | 5,
  processIdentity: (
    pid: number,
  ) => string | null = currentStrictProcessStartIdentity,
  knownIdentity?: TmuxServerIdentity,
): {
  resource: string;
  paneId: string;
  identity: TmuxServerIdentity;
  windowId?: string;
} | null {
  const lines = output.split(/\r?\n/).filter((line) => line.length > 0);
  const candidates = lines.filter(
    (line) => line.split("\t").length === resourceFields,
  );
  if (candidates.length !== 1) return null;
  const fields = candidates[0]!.split("\t");
  // A 5-field record appends the window's native id after the pid.
  const trailing = resourceFields === 5 ? 1 : 0;
  const resource = resourceFields >= 4 ? fields[0]! : "";
  const paneIndex = resourceFields === 3 ? 0 : 1;
  const paneId = fields[paneIndex]!;
  const socketPath = fields[resourceFields - 2 - trailing]!;
  const pid = parseExactPositivePid(fields[resourceFields - 1 - trailing]!);
  const windowId = trailing ? fields[resourceFields - 1]! : undefined;
  if (
    (resourceFields >= 4 && !resource) ||
    !/^%\d+$/.test(paneId) ||
    !pid ||
    !socketPath ||
    (windowId !== undefined && !/^@\d+$/.test(windowId))
  )
    return null;
  const identity =
    knownIdentity &&
    knownIdentity.socket_path === socketPath &&
    knownIdentity.server_pid === pid
      ? knownIdentity
      : buildTmuxServerIdentity(socketPath, pid, processIdentity);
  if (!identity) return null;
  return windowId === undefined
    ? { resource, paneId, identity }
    : { resource, paneId, identity, windowId };
}

/**
 * Capture the selected tmux server's endpoint and strict process incarnation.
 *
 * With no endpoint argument the ambient tmux context is queried once. When an
 * endpoint is supplied, every query is explicitly bound to that socket.
 * Failure is represented as `null` (unknown), never as a synthetic identity.
 */
export async function captureTmuxServerIdentity(
  selectedEndpoint?: string,
  dependencies: TmuxServerIdentityDependencies = {},
): Promise<TmuxServerIdentity | null> {
  const deps = { ...defaultTmuxServerIdentityDependencies, ...dependencies };
  if (
    selectedEndpoint !== undefined &&
    !isValidTmuxServerIdentity({
      socket_path: selectedEndpoint,
      server_pid: 1,
      process_started_at: "probe",
    })
  ) {
    return null;
  }
  const args =
    selectedEndpoint === undefined
      ? ["display-message", "-p", "#{socket_path}\t#{pid}"]
      : tmuxArgsForIdentity(
          {
            socket_path: selectedEndpoint,
            server_pid: 1,
            process_started_at: "probe",
          },
          ["display-message", "-p", "#{socket_path}\t#{pid}"],
        );
  try {
    const result = await deps.tmuxQuery(
      args,
      selectedEndpoint === undefined
        ? undefined
        : {
            timeout: 2_000,
            stripTmux: true,
          },
    );
    if (result.stderr.trim()) return null;
    const fields = parseTmuxServerFields(result.stdout);
    if (
      !fields ||
      (selectedEndpoint !== undefined && fields.socketPath !== selectedEndpoint)
    )
      return null;
    return buildTmuxServerIdentity(
      fields.socketPath,
      fields.pid,
      deps.processIdentity,
    );
  } catch {
    return null;
  }
}

/**
 * Compare one persisted tmux identity with the process and server currently
 * reachable at its captured socket. Only affirmative process evidence can
 * produce `dead`; all probe failures remain `unknown`.
 */
export async function observeTmuxServerIdentity(
  expected: TmuxServerIdentity,
  dependencies: TmuxServerIdentityDependencies = {},
): Promise<TmuxServerIdentityObservation> {
  const deps = { ...defaultTmuxServerIdentityDependencies, ...dependencies };
  if (
    !isValidTmuxServerIdentity(expected) ||
    !isValidStrictProcessStartIdentity(expected.process_started_at)
  )
    return "unknown";

  const singleWindowsProbe =
    process.platform === "win32" &&
    dependencies.processObservation === undefined;
  if (singleWindowsProbe) {
    try {
      process.kill(expected.server_pid, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH"
        ? "dead"
        : "unknown";
    }
  } else {
    let processState: ProcessIdentityObservation;
    try {
      processState = deps.processObservation({
        server_pid: expected.server_pid,
        process_started_at: expected.process_started_at,
      });
    } catch {
      return "unknown";
    }
    if (processState === "dead") return "dead";
    if (processState !== "matching") return "unknown";
  }

  try {
    const result = await deps.tmuxQuery(
      tmuxArgsForIdentity(expected, ["display-message", "-p", "#{pid}"]),
      { timeout: 2_000, stripTmux: true },
    );
    if (result.stderr.trim()) return "unknown";
    const lines = result.stdout
      .split(/\r?\n/)
      .filter((line) => line.length > 0);
    if (lines.length !== 1) return "unknown";
    const actualPid = parseExactPositivePid(lines[0]!);
    if (actualPid !== expected.server_pid) return "unknown";
    const actualStart = deps.processIdentity(actualPid);
    if (
      singleWindowsProbe &&
      actualStart &&
      isValidStrictProcessStartIdentity(actualStart) &&
      actualStart !== expected.process_started_at
    )
      return "dead";
    if (!actualStart || actualStart !== expected.process_started_at)
      return "unknown";
    if (singleWindowsProbe) {
      try {
        process.kill(actualPid, 0);
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH"
          ? "dead"
          : "unknown";
      }
    }
    return "matching";
  } catch {
    // A query failure alone cannot prove that the recorded process died.
    return "unknown";
  }
}

export interface TmuxServerIdentityGuardOptions {
  processIdentity?: (pid: number) => string | null;
}

/**
 * Read-only server-incarnation guard used inside tmux's `if-shell`
 * condition. Returns a process exit status (0 success, 1 fail closed).
 */
export function runTmuxServerIdentityGuard(
  expected: TmuxServerIdentity,
  formattedActualServerPid: string,
  formattedActualSocket?: string,
  options: TmuxServerIdentityGuardOptions = {},
): 0 | 1 {
  if (
    !isValidTmuxServerIdentity(expected) ||
    !isValidStrictProcessStartIdentity(expected.process_started_at)
  )
    return 1;
  const actualPid = parseExactPositivePid(formattedActualServerPid);
  if (actualPid !== expected.server_pid) return 1;
  if (
    formattedActualSocket !== undefined &&
    formattedActualSocket.trim() !== expected.socket_path
  )
    return 1;
  const processIdentity =
    options.processIdentity ?? currentStrictProcessStartIdentity;
  let actualStart: string | null;
  try {
    actualStart = processIdentity(actualPid);
  } catch {
    return 1;
  }
  return actualStart === expected.process_started_at ? 0 : 1;
}

function encodeTmuxServerIdentity(identity: TmuxServerIdentity): string {
  return Buffer.from(JSON.stringify(identity), "utf8").toString("base64url");
}

/**
 * Distinguish a POSIX tmux session from native psmux on Windows. psmux also
 * exports TMUX, but identifies its socket namespace under `/tmp/psmux-*`.
 * @internal Exported for testing only.
 */
export function isPosixTmuxSession(): boolean {
  const tmuxValue = process.env.TMUX;
  if (!tmuxValue) return false;

  const parts = tmuxValue.split(",");
  if (parts.length !== 3 || !parts[0] || !/^[0-9]+$/.test(parts[1]!))
    return false;

  // Native psmux exports TMUX too, using `/tmp/psmux-<pid>/<namespace>`;
  // the presence of TMUX alone therefore cannot identify a POSIX shell.
  const socketPath = parts[0]!.replace(/\\/g, "/");
  return !/^\/tmp\/psmux-[^/]+(?:\/|$)/i.test(socketPath);
}

/**
 * Whether the `tmux` that OMC calls is native psmux. MSYS tmux runs POSIX
 * commands; psmux uses PowerShell even when the parent process has MSYS
 * variables and psmux sets a valid TMUX value.
 */
function isNativePsmux(): boolean {
  return (
    process.platform === "win32" &&
    (!isUnixLikeOnWindows() || !isPosixTmuxSession())
  );
}

/**
 * Generate the tmux server identity guard condition for the native shell.
 * On native Windows and native psmux, generates PowerShell syntax even when
 * OMC's parent process runs under MSYS/Git Bash; psmux independently chooses
 * PowerShell for its `if-shell` implementation. POSIX tmux uses POSIX syntax.
 * @internal Exported for testing only.
 */
export function tmuxServerGuardCondition(identity: TmuxServerIdentity): string {
  const runtime = resolveTmuxServerGuardRuntime();
  const runtimePath = tmuxFormatEscape(runtime.runtimePath);
  const nodePath = tmuxFormatEscape(runtime.nodePath);
  const encodedIdentity = tmuxFormatEscape(encodeTmuxServerIdentity(identity));

  if (isNativePsmux()) {
    return tmuxServerGuardConditionPowerShell(
      nodePath,
      runtimePath,
      encodedIdentity,
    );
  }

  // POSIX shell syntax
  return tmuxServerGuardConditionPosix(nodePath, runtimePath, encodedIdentity);
}

/**
 * Generate POSIX shell syntax for the guard condition.
 * Uses `env -i` to create a clean environment and `< /dev/null` for stdin safety.
 * @internal Exported for testing only.
 */
export function tmuxServerGuardConditionPosix(
  nodePath: string,
  runtimePath: string,
  encodedIdentity: string,
): string {
  // `#{pid}` is controlled tmux format syntax. All other values are shell
  // quoted after escaping tmux's `#` expansion characters.
  return [
    shellQuote("/usr/bin/env"),
    "-i",
    shellQuote(nodePath),
    shellQuote(runtimePath),
    "--tmux-server-identity-guard",
    shellQuote(encodedIdentity),
    shellQuote("#{pid}"),
    "<",
    shellQuote("/dev/null"),
  ].join(" ");
}

/**
 * Generate PowerShell syntax for the guard condition.
 * Uses the `&` call operator for invocation in a clean environment.
 * Clears NODE_OPTIONS and other Node-related startup variables to prevent
 * unauthorized module loading before the identity guard runs.
 * Note: The tmux format expansion placeholder `#{pid}` is preserved as-is
 * for tmux to expand it before passing to PowerShell.
 * @internal Exported for testing only.
 */
export function tmuxServerGuardConditionPowerShell(
  nodePath: string,
  runtimePath: string,
  encodedIdentity: string,
): string {
  // Use the call operator (&) with properly quoted arguments. The outer
  // PowerShell process otherwise exits successfully even when a native child
  // exits nonzero, so explicitly propagate the guard's verdict and fail
  // closed if Node cannot be started.
  // Note: `#{pid}` is preserved as literal text for tmux format expansion.
  return [
    "&",
    "{",
    "Remove-Item",
    '@(\"env:NODE_OPTIONS\",\"env:NODE_PATH\",\"env:NODE_PRESERVE_SYMLINKS\")',
    "-ErrorAction",
    "SilentlyContinue",
    ";",
    "&",
    powershellQuote(nodePath),
    powershellQuote(runtimePath),
    powershellQuote("--tmux-server-identity-guard"),
    powershellQuote(encodedIdentity),
    powershellQuote("#{pid}"),
    ";",
    "if ($LASTEXITCODE -eq 0) { exit 0 }",
    "exit 1",
    "}",
  ].join(" ");
}

function tmuxGuardedNativeCommand(
  identity: TmuxServerIdentity,
  nativeCommand: string,
): { condition: string; success: string; failure: string; marker: string } {
  const marker = `OMC_TMUX_GUARD_OK_${randomGuardMarker()}`;
  const condition = tmuxServerGuardCondition(identity);
  return {
    condition,
    success: `${nativeCommand}; display-message -p ${shellQuote(marker)}`,
    failure: `display-message -p ${shellQuote(`OMC_TMUX_GUARD_FAIL_${marker}`)}`,
    marker,
  };
}

let guardMarkerCounter = 0;
function randomGuardMarker(): string {
  guardMarkerCounter = (guardMarkerCounter + 1) % 1_000_000;
  return `${process.pid}_${Date.now().toString(36)}_${guardMarkerCounter.toString(36)}`;
}

/**
 * `-t <session>` for the `if-shell` of psmux, which runs one server per session
 * and expands the `#{pid}` of the guard only on a server it can find (#6619).
 * For `if-shell`, psmux 3.4.0 finds it by a session name, not by a pane or
 * window id, so the name is looked up for an id. Without a name the command
 * goes out as before. tmux needs no target here and gets none.
 */
async function psmuxGuardTarget(
  identity: TmuxServerIdentity,
  target: string | undefined,
): Promise<string[]> {
  if (target === undefined || !isNativePsmux()) return [];
  if (!/^[%@$]/.test(target)) {
    const session = target.replace(/^=/, "").split(":")[0];
    return session ? ["-t", session] : [];
  }
  try {
    const { stdout, stderr } = await tmuxCmdAsync(
      tmuxArgsForIdentity(identity, [
        "display-message",
        "-p",
        "-t",
        target,
        "#{session_name}",
      ]),
      { timeout: 5_000, stripTmux: true },
    );
    const session = stdout.trim();
    return !stderr.trim() && /^[^:%@$#=][^:\r\n]*$/.test(session)
      ? ["-t", session]
      : [];
  } catch {
    return [];
  }
}

/** `target` names an existing session, window or pane that the command works on; undefined while there is none yet. */
async function runGuardedNativeTmuxCommand(
  identity: TmuxServerIdentity,
  nativeCommand: string,
  target: string | undefined,
): Promise<{
  outcome: "executed" | "not_executed" | "unknown";
  stdout: string;
  stderr: string;
}> {
  if (!isValidTmuxServerIdentity(identity))
    return { outcome: "unknown", stdout: "", stderr: "" };
  const guardTarget = await psmuxGuardTarget(identity, target);
  const guarded = tmuxGuardedNativeCommand(identity, nativeCommand);
  try {
    const result = await tmuxCmdAsync(
      tmuxArgsForIdentity(identity, [
        "if-shell",
        ...guardTarget,
        guarded.condition,
        guarded.success,
        guarded.failure,
      ]),
      { timeout: 5_000, stripTmux: true },
    );
    if (result.stderr.trim())
      return {
        outcome: "unknown",
        stdout: result.stdout,
        stderr: result.stderr,
      };
    const outputLines = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const failureMarker = `OMC_TMUX_GUARD_FAIL_${guarded.marker}`;
    if (outputLines.includes(failureMarker)) {
      return {
        outcome: "not_executed",
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }
    if (outputLines.includes(guarded.marker)) {
      return {
        outcome: "executed",
        stdout: result.stdout,
        stderr: result.stderr,
      };
    }
    return { outcome: "unknown", stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return {
      outcome: "unknown",
      stdout: "",
      stderr: isTmuxServerNotFoundError(error)
        ? "tmux_server_unavailable"
        : redactBoundedDiagnostic(error),
    };
  }
}

async function runGuardedNativeTmuxCreationCommand(
  identity: TmuxServerIdentity,
  nativeCommand: string,
  target: string | undefined,
  resourceFields: 3 | 4,
): ReturnType<typeof runGuardedNativeTmuxCommand> {
  const result = await runGuardedNativeTmuxCommand(
    identity,
    nativeCommand,
    target,
  );
  if (result.outcome !== "unknown" || result.stderr.trim()) return result;

  // psmux can return a successful `-P -F` creation record while omitting a
  // following `display-message -p` marker. Accept only a well-formed record
  // bound to the already-captured server incarnation as proof of execution.
  const record = parseTmuxCreationRecord(
    result.stdout,
    resourceFields,
    currentStrictProcessStartIdentity,
    identity,
  );
  if (!record || !sameTmuxServerIdentity(record.identity, identity))
    return result;
  return { ...result, outcome: "executed" };
}

function isTmuxServerNotFoundError(error: unknown): boolean {
  const value = error as
    | { stderr?: unknown; stdout?: unknown; message?: unknown }
    | null
    | undefined;
  const text = [value?.stderr, value?.stdout, value?.message]
    .filter((item): item is string => typeof item === "string")
    .join("\n")
    .toLowerCase();
  return /no server running|failed to connect|can't connect|no such file|connection refused|server exited/.test(
    text,
  );
}

export type TeamMultiplexerContext = "tmux" | "cmux" | "none";

export function detectTeamMultiplexerContext(
  env: NodeJS.ProcessEnv = process.env,
): TeamMultiplexerContext {
  if (env.TMUX) return "tmux";
  if (env.CMUX_SURFACE_ID) return "cmux";
  return "none";
}

/**
 * True when running on Windows under MSYS2/Git Bash.
 * Tmux panes run bash in this environment, not cmd.exe.
 */
export function isUnixLikeOnWindows(): boolean {
  return (
    process.platform === "win32" &&
    !!(process.env.MSYSTEM || process.env.MINGW_PREFIX)
  );
}

export async function applyMainVerticalLayout(
  teamTarget: string,
  options: { required?: boolean; tmuxServerIdentity?: TmuxServerIdentity } = {},
): Promise<void> {
  const identity = options.tmuxServerIdentity;
  if (teamTarget.startsWith("cmux:") || isHerdrSessionTarget(teamTarget))
    return;
  if (!identity) {
    if (options.required) throw new Error("tmux_server_identity_missing");
    return;
  }
  try {
    const widthArgs = [
      "display-message",
      "-p",
      "-t",
      teamTarget,
      "#{window_width}",
    ];
    const widthResult = await tmuxCmdAsync(
      tmuxArgsForIdentity(identity, widthArgs),
      { timeout: 2_000, stripTmux: true },
    );
    const width = parseInt(widthResult.stdout.trim(), 10);
    if (!Number.isFinite(width) || width < 40) {
      throw new Error(
        `team_layout_window_width_invalid:${widthResult.stdout.trim() || "empty"}`,
      );
    }
    const half = String(Math.floor(width / 2));
    const setArgs = [
      "set-window-option",
      "-t",
      teamTarget,
      "main-pane-width",
      half,
    ];
    const result = await runGuardedNativeTmuxCommand(
      identity,
      tmuxCommandString(setArgs),
      teamTarget,
    );
    if (result.outcome !== "executed")
      throw new Error("team_layout_server_guard_failed");
  } catch (error) {
    if (options.required || identity) throw error;
    return;
  }

  try {
    const selectArgs = ["select-layout", "-t", teamTarget, "main-vertical"];
    const result = await runGuardedNativeTmuxCommand(
      identity,
      tmuxCommandString(selectArgs),
      teamTarget,
    );
    if (result.outcome !== "executed")
      throw new Error("team_layout_server_guard_failed");
  } catch (error) {
    if (options.required || identity) throw error;
  }
}

async function configureTmuxClipboardAtIdentity(
  identity: TmuxServerIdentity,
  sessionTarget: string,
): Promise<void> {
  const setOption = async (args: string[]) => {
    const result = await runGuardedNativeTmuxCommand(
      identity,
      tmuxCommandString(args),
      sessionTarget,
    );
    if (result.outcome !== "executed")
      throw new Error("tmux_server_guard_failed");
  };
  await setOption(["set-option", "-t", sessionTarget, "set-clipboard", "on"]);

  let terminalFeatures = "";
  const result = await tmuxCmdAsync(
    tmuxArgsForIdentity(identity, [
      "show-options",
      "-t",
      sessionTarget,
      "-v",
      "terminal-features",
    ]),
    { timeout: 2_000, stripTmux: true },
  );
  if (result.stderr.trim()) throw new Error("tmux_server_observation_failed");
  terminalFeatures = result.stdout;
  if (!hasUniversalClipboardFeature(terminalFeatures)) {
    await setOption([
      "set-option",
      "-at",
      sessionTarget,
      "terminal-features",
      ",*:clipboard",
    ]);
  }
}

function hasUniversalClipboardFeature(features: string): boolean {
  return features
    .split(/\r?\n|,/)
    .map((feature) => feature.trim())
    .some(
      (feature) =>
        feature === "*:clipboard" || feature.startsWith("*:clipboard:"),
    );
}

function isCmuxContext(): boolean {
  return detectTeamMultiplexerContext() === "cmux";
}

/**
 * A pane id names a cmux surface only inside a cmux session (issue #4816).
 * tmux ids (`%N`) and herdr ids (`w<id>:p<id>`, e.g. `w2FQ:p16`) never do.
 */
export function isCmuxSurfaceTarget(value: string | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("%")) return false;
  if (isHerdrPaneId(trimmed)) return false;
  return isCmuxContext();
}

export type TeamPaneProvider = "tmux" | "cmux" | "herdr";

/**
 * Resolve the configured team multiplexer backend: explicit argument wins
 * (callers that already loaded plugin config), then OMC_TEAM_MULTIPLEXER,
 * then team.ops.multiplexer from the plugin config, then tmux.
 */
export function resolveTeamMultiplexer(
  explicit?: "tmux" | "herdr" | "herdr-core",
  env: NodeJS.ProcessEnv = process.env,
): "tmux" | "herdr" | "herdr-core" {
  if (explicit === "herdr-core") return explicit;
  if (explicit === "herdr" || explicit === "tmux") return explicit;
  const raw = (env.OMC_TEAM_MULTIPLEXER ?? "").trim().toLowerCase();
  if (raw === "herdr-core") return raw;
  if (raw === "herdr") return "herdr";
  if (raw === "tmux") return "tmux";
  try {
    const pluginConfig = loadConfig();
    if (pluginConfig.team?.ops?.multiplexer === "herdr-core") return "herdr-core";
    if (pluginConfig.team?.ops?.multiplexer === "herdr") return "herdr";
  } catch {
    // Config problems surface through the config loading path itself.
  }
  return "tmux";
}

/** Herdr pane ids look like `wN:pM` (workspace-qualified, never `%N`). */
export const isHerdrPaneId = _isHerdrPaneId;

/** Herdr team sessions are persisted as `herdr:<workspace_id>`. */
export function isHerdrSessionTarget(
  value: string | undefined | null,
): boolean {
  return typeof value === "string" && value.trim().startsWith("herdr:");
}

/**
 * Provider for a persisted team target. The session marker is authoritative;
 * the pane-id grammar disambiguates when only a pane is known. Herdr panes
 * must never fall through to the cmux branch (opaque non-`%` ids).
 */
export function providerForTeamTarget(
  sessionName: string | undefined | null,
  paneId?: string | null,
): TeamPaneProvider {
  if (isHerdrSessionTarget(sessionName) || isHerdrPaneId(paneId ?? undefined))
    return "herdr";
  // Issue #4261: a cmux:N session with a tmux-format pane is the tmux-compat
  // layer, not a cmux surface (verifyTeamTargetOwnership agrees).
  const tmuxFormatPane =
    typeof paneId === "string" && /^%\d+$/.test(paneId.trim());
  if (
    (typeof sessionName === "string" &&
      sessionName.startsWith("cmux:") &&
      !tmuxFormatPane) ||
    (typeof paneId === "string" &&
      paneId.trim().length > 0 &&
      !paneId.trim().startsWith("%"))
  ) {
    return "cmux";
  }
  return "tmux";
}

function parseCmuxSurfaceId(output: string): string {
  const trimmed = output.trim();
  const uuidMatch = trimmed.match(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
  );
  if (uuidMatch) return uuidMatch[0];
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const token = tokens[0] === "OK" ? tokens[1] : tokens[0];
  if (!token)
    throw new Error(`Failed to resolve cmux surface id: "${trimmed}"`);
  return token;
}

async function cmuxSplitSurface(
  targetSurfaceId: string,
  direction: "right" | "down",
  _cwd: string,
): Promise<{ stdout: string; stderr: string; paneId: string | null }> {
  const args = ["new-split", direction, "--surface", targetSurfaceId];
  if (process.env.CMUX_WORKSPACE_ID)
    args.push("--workspace", process.env.CMUX_WORKSPACE_ID);
  const result = await cmuxExecAsync(args);
  let paneId: string | null = null;
  try {
    paneId = parseCmuxSurfaceId(result.stdout);
  } catch {
    /* successful split with unparseable identity */
  }
  return { ...result, paneId };
}

async function cmuxCloseSurface(surfaceId: string): Promise<void> {
  await cmuxExecAsync(["close-surface", "--surface", surfaceId]);
}

export const TMUX_MAILBOX_PANE_ID = /^%\d+$/;
export const TMUX_MAILBOX_TARGET = /^[^\s:]+(?::[^\s:]+)?$/;

function exactTmuxPaneMembershipTarget(providerTarget: string): {
  target: string;
  sessionScope: boolean;
} | null {
  // Native tmux IDs are already exact and must not be passed through the
  // name-matching `=` syntax. Keep the accepted ID shapes narrow so an
  // ambiguous `$`/`@` target cannot become a destructive name lookup.
  if (/^\$\d+$/.test(providerTarget)) {
    return { target: providerTarget, sessionScope: true };
  }
  if (/^@\d+$/.test(providerTarget)) {
    return { target: providerTarget, sessionScope: false };
  }
  if (/^[\$@]/.test(providerTarget)) return null;

  // A bare session target must carry the trailing colon. Without a window
  // component, tmux treats the exact target as a pane/window name and rejects
  // it. Session-scoped listing then covers every window in that exact session.
  if (!providerTarget.includes(":")) {
    return { target: `=${providerTarget}:`, sessionScope: true };
  }

  const separator = providerTarget.indexOf(":");
  if (separator <= 0 || separator === providerTarget.length - 1) return null;
  if (providerTarget.indexOf(":", separator + 1) !== -1) return null;
  const sessionName = providerTarget.slice(0, separator);
  const windowName = providerTarget.slice(separator + 1);
  if (
    !sessionName ||
    !windowName ||
    sessionName.startsWith("=") ||
    windowName.startsWith("=") ||
    (windowName.startsWith("$") && !/^\$\d+$/.test(windowName)) ||
    (windowName.startsWith("@") && !/^@\d+$/.test(windowName))
  ) {
    return null;
  }

  const sessionTarget = `=${sessionName}`;
  const windowTarget =
    /^\d+$/.test(windowName) || /^@\d+$/.test(windowName)
      ? windowName
      : `=${windowName}`;
  return { target: `${sessionTarget}:${windowTarget}`, sessionScope: false };
}

function isExactOpaqueCmuxIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    !/[\x00-\x1f\x7f\s]/.test(value)
  );
}

function parseCmuxResourceIds(
  output: string,
  collectionName: "panes" | "surfaces",
): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output) as unknown;
  } catch {
    return null;
  }

  const entries = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as Record<string, unknown>)[collectionName])
      ? ((parsed as Record<string, unknown>)[collectionName] as unknown[])
      : null;
  if (!entries) return null;

  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      return null;
    const id = (entry as Record<string, unknown>).id;
    if (!isExactOpaqueCmuxIdentifier(id)) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

type MailboxOwnershipCommand = (
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

export interface MailboxTargetOwnershipDependencies {
  tmuxExec: MailboxOwnershipCommand;
  cmuxExec: MailboxOwnershipCommand;
  /** Injectable Herdr exec (execFile shape) for the Herdr ownership proof. */
  herdrExec?: HerdrExecOptions["execFn"];
  serverIdentityDependencies?: TmuxServerIdentityDependencies;
}

const defaultMailboxTargetOwnershipDependencies: MailboxTargetOwnershipDependencies =
  {
    tmuxExec: (args) => tmuxExecAsync(args),
    cmuxExec: cmuxExecAsync,
  };

/**
 * Proves that a configured direct-mailbox target still belongs to its exact
 * provider target. This performs read-only provider queries and never touches
 * a candidate pane/surface.
 */
export async function verifyTeamTargetOwnership(
  target: MailboxNotificationTarget,
  dependencies: MailboxTargetOwnershipDependencies = defaultMailboxTargetOwnershipDependencies,
): Promise<MailboxTargetOwnership> {
  // Issue #4261: cmux's tmux-compat layer sets session names like 'cmux:N' but paneId
  // remains tmux-format (%...). Determine provider by both session prefix AND pane id format:
  // Only use 'cmux' provider if session starts with 'cmux:' AND pane id is cmux-format.
  // If pane id is tmux-format (%...) then use tmux provider even if session is 'cmux:...'.
  // A herdr session must pair with a herdr pane and nothing else pairs with one.
  if (
    isHerdrSessionTarget(target.providerTarget) !==
    isHerdrPaneId(target.paneId)
  )
    return { kind: "provider_mismatch" };
  const isNativeCmuxPaneFormat = !TMUX_MAILBOX_PANE_ID.test(target.paneId);
  let expectedProvider: "tmux" | "cmux" | "herdr";
  if (
    isHerdrSessionTarget(target.providerTarget) &&
    isHerdrPaneId(target.paneId)
  ) {
    expectedProvider = "herdr";
  } else if (
    target.providerTarget.startsWith("cmux:") &&
    isNativeCmuxPaneFormat
  ) {
    expectedProvider = "cmux";
  } else {
    expectedProvider = "tmux";
  }
  if (target.provider !== expectedProvider)
    return { kind: "provider_mismatch" };

  if (target.provider === "herdr") {
    if (
      typeof target.providerTarget !== "string" ||
      target.providerTarget.length === 0 ||
      target.providerTarget !== target.providerTarget.trim() ||
      !isHerdrPaneId(target.paneId)
    ) {
      return { kind: "unavailable" };
    }
    try {
      // Pre-launch ownership proves pane existence + membership in the
      // configured workspace, not agent liveness: a freshly allocated worker
      // tab hosts only a shell until spawnOwnedWorkerInPane delivers the
      // start command, so requiring a live agent here would reject every new
      // tab as foreign. Live-agent presence stays a post-launch liveness
      // concern (getWorkerLiveness). A workspace query that cannot be
      // answered yields 'unavailable', never proof the pane is foreign.
      const membership = await herdrPaneWorkspaceMembership(
        target.paneId,
        herdrWorkspaceIdFromSessionTarget(target.providerTarget),
        { execFn: dependencies.herdrExec },
      );
      if (membership === "unavailable") return { kind: "unavailable" };
      if (membership === "foreign") return { kind: "foreign" };
      return {
        kind: "owned",
        provider: "herdr",
        providerTarget: target.providerTarget,
        paneId: target.paneId,
      };
    } catch {
      return { kind: "unavailable" };
    }
  }

  if (target.provider === "tmux") {
    if (
      !isValidTmuxServerIdentity(
        (
          target as MailboxNotificationTarget & {
            tmuxServerIdentity?: TmuxServerIdentity;
          }
        ).tmuxServerIdentity,
      ) ||
      typeof target.providerTarget !== "string" ||
      target.providerTarget.length === 0 ||
      target.providerTarget !== target.providerTarget.trim() ||
      !TMUX_MAILBOX_TARGET.test(target.providerTarget) ||
      !TMUX_MAILBOX_PANE_ID.test(target.paneId)
    ) {
      return { kind: "unavailable" };
    }

    const tmuxServerIdentity = (
      target as MailboxNotificationTarget & {
        tmuxServerIdentity: TmuxServerIdentity;
      }
    ).tmuxServerIdentity;
    if (
      (await observeTmuxServerIdentity(
        tmuxServerIdentity,
        dependencies.serverIdentityDependencies,
      )) !== "matching"
    ) {
      return { kind: "unavailable" };
    }

    try {
      const membershipTarget = exactTmuxPaneMembershipTarget(
        target.providerTarget,
      );
      if (!membershipTarget) return { kind: "unavailable" };
      const result = await dependencies.tmuxExec(
        tmuxArgsForIdentity(tmuxServerIdentity, [
          "list-panes",
          ...(membershipTarget.sessionScope ? ["-s"] : []),
          "-t",
          membershipTarget.target,
          "-F",
          "#{pane_id}",
        ]),
      );
      if (result.stderr.trim()) return { kind: "unavailable" };
      if (
        (await observeTmuxServerIdentity(
          tmuxServerIdentity,
          dependencies.serverIdentityDependencies,
        )) !== "matching"
      )
        return { kind: "unavailable" };
      const paneIds: string[] = [];
      for (const line of result.stdout.split(/\r?\n/)) {
        const paneId = line.trim();
        if (!paneId) continue;
        if (!TMUX_MAILBOX_PANE_ID.test(paneId)) return { kind: "unavailable" };
        if (!paneIds.includes(paneId)) paneIds.push(paneId);
      }
      if (paneIds.length === 0) return { kind: "unavailable" };
      return paneIds.includes(target.paneId)
        ? {
            kind: "owned",
            provider: "tmux",
            providerTarget: target.providerTarget,
            paneId: target.paneId,
            tmuxServerIdentity: { ...tmuxServerIdentity },
          }
        : { kind: "foreign" };
    } catch {
      return { kind: "unavailable" };
    }
  }

  const workspace = target.providerTarget.slice("cmux:".length);
  if (
    !isExactOpaqueCmuxIdentifier(workspace) ||
    !isExactOpaqueCmuxIdentifier(target.paneId) ||
    TMUX_MAILBOX_PANE_ID.test(target.paneId)
  ) {
    return { kind: "unavailable" };
  }

  try {
    const panes = parseCmuxResourceIds(
      (
        await dependencies.cmuxExec([
          "--json",
          "list-panes",
          "--workspace",
          workspace,
        ])
      ).stdout,
      "panes",
    );
    if (!panes || panes.length === 0) return { kind: "unavailable" };

    let unparsedPane = false;
    for (const pane of panes) {
      const surfacesOutput = (
        await dependencies.cmuxExec([
          "--json",
          "list-pane-surfaces",
          "--workspace",
          workspace,
          "--pane",
          pane,
        ])
      ).stdout;

      // Parse surfaces, checking both 'id' (UUID) and 'ref' fields
      // to handle both UUID and ref format returns from cmux.
      // Issue #4261: cmux new-split may return surface by ref (e.g., surface:1000060015)
      // while list-pane-surfaces returns both id (UUID) and ref.
      let surfaceList: { id: string; ref?: string }[] | null = null;
      let skippedEntries = 0;
      try {
        const parsed = JSON.parse(surfacesOutput) as unknown;
        const entries = Array.isArray(parsed)
          ? parsed
          : parsed &&
              typeof parsed === "object" &&
              Array.isArray((parsed as Record<string, unknown>).surfaces)
            ? ((parsed as Record<string, unknown>).surfaces as unknown[])
            : null;
        if (entries && Array.isArray(entries)) {
          surfaceList = [];
          for (const entry of entries) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              skippedEntries += 1;
              continue;
            }
            const id = (entry as Record<string, unknown>).id;
            const ref = (entry as Record<string, unknown>).ref;
            if (isExactOpaqueCmuxIdentifier(id)) {
              surfaceList.push({
                id: id as string,
                ref: isExactOpaqueCmuxIdentifier(ref)
                  ? (ref as string)
                  : undefined,
              });
            } else {
              skippedEntries += 1;
            }
          }
        }
      } catch {
        // JSON parse error
      }

      // An unreadable pane listing proves nothing. Neither does an empty one or
      // one with entries that could not be read: the target may sit in one of
      // those. Keep checking the remaining panes; without a match, only a
      // fully readable listing from every pane proves the target is foreign.
      if (!surfaceList) {
        unparsedPane = true;
        continue;
      }

      // Match against both id (UUID) and ref fields
      if (
        surfaceList.some(
          (surface) =>
            surface.id === target.paneId || surface.ref === target.paneId,
        )
      ) {
        return {
          kind: "owned",
          provider: "cmux",
          providerTarget: target.providerTarget,
          paneId: target.paneId,
        };
      }
      if (surfaceList.length === 0 || skippedEntries > 0) unparsedPane = true;
    }
    return unparsedPane ? { kind: "unavailable" } : { kind: "foreign" };
  } catch {
    return { kind: "unavailable" };
  }
}

async function verifyCmuxTargetOwnershipWithRetry(
  target: MailboxNotificationTarget,
  dependencies: MailboxTargetOwnershipDependencies,
): Promise<MailboxTargetOwnership> {
  let membership = await verifyTeamTargetOwnership(target, dependencies);
  if (membership.kind === "owned" || membership.kind === "provider_mismatch")
    return membership;

  // cmux allocates a new surface before it becomes visible in list-panes.
  // Retry the authoritative membership query rather than delaying once and
  // assuming the new surface is ready. Each retry observes provider state.
  for (let attempt = 1; attempt < CMUX_MEMBERSHIP_RETRY_ATTEMPTS; attempt++) {
    await sleep(CMUX_MEMBERSHIP_RETRY_INTERVAL_MS);
    membership = await verifyTeamTargetOwnership(target, dependencies);
    if (membership.kind === "owned" || membership.kind === "provider_mismatch")
      return membership;
  }
  return membership;
}

export type DirectMailboxEffectResult =
  | { kind: "not_attempted"; reason: string }
  | {
      kind: "confirmed";
      transport: "tmux_send_keys";
      reason: "worker_pane_notified" | "leader_pane_notified";
    }
  | {
      kind: "not_submitted";
      transport: "tmux_send_keys";
      reason: "notification_not_submitted";
    }
  | {
      kind: "attempted_unconfirmed";
      transport: "tmux_send_keys";
      reason: "notification_delivery_uncertain";
      cause: "returned_false" | "threw" | "vanished";
    };

export interface DirectMailboxEffectOptions {
  /**
   * `submit_only` sends Enter for text OMC typed earlier into this pane. A pane with no record of that text gets the text typed again.
   */
  mode?: "type_and_submit" | "submit_only";
  /** A repeated attempt waits for the pane input lock briefly, not for the full wait. */
  retry?: boolean;
}

/** Maps a guarded input result to a mailbox effect. `held` is `not_submitted`: the text stayed in the field. */
function directMailboxEffectFromGuarded(
  result: GuardedInputResult,
  leader: boolean,
): DirectMailboxEffectResult {
  switch (result.kind) {
    case "submitted":
      return {
        kind: "confirmed",
        transport: "tmux_send_keys",
        reason: leader ? "leader_pane_notified" : "worker_pane_notified",
      };
    case "not_attempted":
      return { kind: "not_attempted", reason: result.reason };
    case "held":
      return {
        kind: "not_submitted",
        transport: "tmux_send_keys",
        reason: "notification_not_submitted",
      };
    case "uncertain":
      return {
        kind: "attempted_unconfirmed",
        transport: "tmux_send_keys",
        reason: "notification_delivery_uncertain",
        cause: result.cause,
      };
  }
}

export interface DirectMailboxEffectDependencies {
  sendWorker: typeof sendToWorker;
  sendLeader: typeof injectToLeaderPane;
  serverIdentityDependencies?: TmuxServerIdentityDependencies;
}

const defaultDirectMailboxEffectDependencies: DirectMailboxEffectDependencies =
  {
    sendWorker: sendToWorker,
    sendLeader: injectToLeaderPane,
  };

/**
 * Direct-mailbox-only adapter. Once the public boolean transport has been
 * called, a false result or exception is conservatively treated as uncertain.
 */
export async function invokeDirectMailboxEffect(
  target: MailboxNotificationTarget,
  message: string,
  dependencies: DirectMailboxEffectDependencies = defaultDirectMailboxEffectDependencies,
  options: DirectMailboxEffectOptions = {},
): Promise<DirectMailboxEffectResult> {
  if (!target.paneId || !message)
    return { kind: "not_attempted", reason: "mailbox_target_missing" };
  if (target.provider === "cmux" && !isCmuxContext()) {
    return { kind: "not_attempted", reason: "mailbox_membership_unresolvable" };
  }
  if (target.provider === "tmux") {
    const tmuxServerIdentity = (
      target as MailboxNotificationTarget & {
        tmuxServerIdentity?: TmuxServerIdentity;
      }
    ).tmuxServerIdentity;
    if (!isValidTmuxServerIdentity(tmuxServerIdentity)) {
      return {
        kind: "not_attempted",
        reason: "mailbox_membership_unresolvable",
      };
    }
    const serverState = await observeTmuxServerIdentity(
      tmuxServerIdentity,
      dependencies.serverIdentityDependencies,
    );
    if (serverState !== "matching") {
      return {
        kind: "not_attempted",
        reason: "mailbox_membership_unresolvable",
      };
    }
    const membership = await verifyTeamTargetOwnership(target, {
      ...defaultMailboxTargetOwnershipDependencies,
      ...(dependencies.serverIdentityDependencies
        ? {
            serverIdentityDependencies: dependencies.serverIdentityDependencies,
          }
        : {}),
    });
    if (membership.kind !== "owned") {
      return {
        kind: "not_attempted",
        reason: "mailbox_membership_unresolvable",
      };
    }
    const text =
      target.recipientRole === "leader"
        ? `[OMC_TMUX_INJECT] ${message}`.slice(0, 200)
        : message;
    try {
      const result = await typeAndSubmitGuarded({
        ...options,
        paneId: target.paneId,
        text,
        identity: tmuxServerIdentity,
        lockWaitMs: options.retry ? PANE_LOCK_SHORT_WAIT_MS : PANE_LOCK_WAIT_MS,
        serverIdentityDependencies: dependencies.serverIdentityDependencies,
        protectDraft:
          target.recipientRole === "leader" && leaderDraftGuardEnabled(),
      });
      return directMailboxEffectFromGuarded(
        result,
        target.recipientRole === "leader",
      );
    } catch {
      return {
        kind: "attempted_unconfirmed",
        transport: "tmux_send_keys",
        reason: "notification_delivery_uncertain",
        cause: "threw",
      };
    }
  }
  // cmux and Herdr have no input-field read, so submit_only cannot check the text is there: it sends nothing.
  if (options.mode === "submit_only")
    return {
      kind: "not_submitted",
      transport: "tmux_send_keys",
      reason: "notification_not_submitted",
    };
  // A choice dialog open on the pane takes the typed text as its answer. A recognized Claude field is not one.
  const dialog = await capturePaneObservation(target.paneId, {
    operation: "mailbox-dialog-check",
  });
  const dialogField = dialog.ok ? readPaneInputField(dialog.captured) : undefined;
  const inClaudeField =
    dialogField !== undefined &&
    dialogField.kind !== "unknown" &&
    dialogField.agent === "claude";
  if (dialog.ok && !inClaudeField && paneShowsChoiceDialog(dialog.captured))
    return { kind: "not_attempted", reason: "choice_dialog_open" };
  try {
    const notified =
      target.recipientRole === "leader"
        ? await dependencies.sendLeader(
            target.providerTarget,
            target.paneId,
            message,
          )
        : await dependencies.sendWorker(
            target.providerTarget,
            target.paneId,
            message,
          );
    return notified
      ? {
          kind: "confirmed",
          transport: "tmux_send_keys",
          reason:
            target.recipientRole === "leader"
              ? "leader_pane_notified"
              : "worker_pane_notified",
        }
      : {
          kind: "attempted_unconfirmed",
          transport: "tmux_send_keys",
          reason: "notification_delivery_uncertain",
          cause: "returned_false",
        };
  } catch {
    return {
      kind: "attempted_unconfirmed",
      transport: "tmux_send_keys",
      reason: "notification_delivery_uncertain",
      cause: "threw",
    };
  }
}

export type TeamSessionMode =
  | "split-pane"
  | "dedicated-window"
  | "detached-session";

export interface TeamSession {
  sessionName: string;
  leaderPaneId: string;
  workerPaneIds: string[];
  sessionMode: TeamSessionMode;
  /** Present only for tmux-backed sessions; CMUX must not receive a fake one. */
  tmuxServerIdentity?: TmuxServerIdentity;
}

export interface TeamSessionCreationEvidence {
  provider: "tmux" | "cmux";
  operation: string;
  rawOutput: string;
  stderr: string;
  /** Diagnostic only; never treated as a persisted server identity. */
  socketPath?: string;
  tmuxServerIdentity?: TmuxServerIdentity;
}

/**
 * Raised when startup created native resources but identity-bound rollback
 * could not prove that every resource was removed. Callers must retain the
 * pending lifecycle state and use `partialSession` as cleanup evidence; they
 * must not declare the team cleaned from the error message alone.
 * `cleanupStatus` is explicitly set to `verified` only when an enclosing
 * rollback boundary proves removal; absent/unknown status is fail-closed.
 */
export class TeamSessionCreationError extends Error {
  readonly partialSession: TeamSession;
  readonly creationEvidence?: TeamSessionCreationEvidence;
  cleanupStatus: "verified" | "unknown" = "unknown";

  constructor(
    message: string,
    partialSession: TeamSession,
    creationEvidence?: TeamSessionCreationEvidence,
  ) {
    super(message);
    this.name = "TeamSessionCreationError";
    this.partialSession = {
      ...partialSession,
      workerPaneIds: [...partialSession.workerPaneIds],
      ...(partialSession.tmuxServerIdentity
        ? { tmuxServerIdentity: { ...partialSession.tmuxServerIdentity } }
        : {}),
    };
    if (creationEvidence) {
      this.creationEvidence = {
        ...creationEvidence,
        ...(creationEvidence.socketPath
          ? { socketPath: creationEvidence.socketPath }
          : {}),
        ...(creationEvidence.tmuxServerIdentity
          ? { tmuxServerIdentity: { ...creationEvidence.tmuxServerIdentity } }
          : {}),
      };
    }
  }
}

export interface CreateTeamSessionOptions {
  newWindow?: boolean;
  /** Team multiplexer backend; defaults to config/env resolution inside. */
  multiplexer?: "tmux" | "herdr" | "herdr-core";
}

export interface WorkerPaneConfig {
  teamName: string;
  workerName: string;
  /** Required for owned launches; omitted by legacy inline/non-owned panes. */
  instanceId?: TeamInstanceId;
  envVars: Record<string, string>;
  launchBinary?: string;
  launchArgs?: string[];
  /** @deprecated Prefer launchBinary + launchArgs for safe argv handling */
  launchCmd?: string;
  cwd: string;
  provider?: CliAgentType;
  launchBootstrapPath?: string;
  launchStateCwd?: string;
  launchContext?: WorkerLaunchContext;
  launchAttempt?: WorkerLaunchAttempt;
  /** Current-launch binary attestation, present when OMC_WORKER_BINARY_ATTEST is on. */
  binaryAttestation?: WorkerBinaryAttestation;
  /** Captured tmux server binding for owned pane delivery. */
  tmuxServerIdentity?: TmuxServerIdentity;
}

/** Shells known to support the `-lc 'exec "$@"'` invocation pattern. */
const SUPPORTED_POSIX_SHELLS = new Set(["sh", "bash", "zsh", "fish", "ksh"]);

export function getDefaultShell(): string {
  if (process.platform === "win32" && !isUnixLikeOnWindows()) {
    return process.env.COMSPEC || "cmd.exe";
  }
  const shell = process.env.SHELL || "/bin/bash";
  // Validate that the shell supports our launch script syntax.
  // Unsupported shells (tcsh, csh, etc.) fall back to /bin/sh.
  const name = basename(shell.replace(/\\/g, "/")).replace(
    /\.(exe|cmd|bat)$/i,
    "",
  );
  if (!SUPPORTED_POSIX_SHELLS.has(name)) {
    return "/bin/sh";
  }
  return shell;
}

/** Shell + rc file pair used for worker pane launch */
export interface WorkerLaunchSpec {
  shell: string;
  rcFile: string | null;
}

const ZSH_CANDIDATES = [
  "/bin/zsh",
  "/usr/bin/zsh",
  "/usr/local/bin/zsh",
  "/opt/homebrew/bin/zsh",
];
const BASH_CANDIDATES = ["/bin/bash", "/usr/bin/bash"];

function pathEntries(envPath: string | undefined): string[] {
  return (envPath ?? "")
    .split(process.platform === "win32" ? ";" : ":")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function pathCandidateNames(candidatePath: string): string[] {
  const base = basename(candidatePath.replace(/\\/g, "/"));
  const bare = base.replace(/\.(exe|cmd|bat)$/i, "");

  if (process.platform === "win32") {
    return Array.from(
      new Set([`${bare}.exe`, `${bare}.cmd`, `${bare}.bat`, bare]),
    );
  }

  return Array.from(new Set([base, bare]));
}

function resolveShellFromPath(candidatePath: string): string | null {
  for (const dir of pathEntries(process.env.PATH)) {
    for (const name of pathCandidateNames(candidatePath)) {
      const full = join(dir, name);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

/** Try a list of shell paths; return first existing path or PATH-discovered binary with its rcFile, or null */
export function resolveShellFromCandidates(
  paths: string[],
  rcFile: string,
): WorkerLaunchSpec | null {
  for (const p of paths) {
    if (existsSync(p)) return { shell: p, rcFile };

    const resolvedFromPath = resolveShellFromPath(p);
    if (resolvedFromPath) return { shell: resolvedFromPath, rcFile };
  }
  return null;
}

/** Check if shellPath is a supported shell (zsh/bash) that exists on disk */
export function resolveSupportedShellAffinity(
  shellPath?: string,
): WorkerLaunchSpec | null {
  if (!shellPath) return null;
  const name = basename(shellPath.replace(/\\/g, "/")).replace(
    /\.(exe|cmd|bat)$/i,
    "",
  );
  if (name !== "zsh" && name !== "bash") return null;
  if (!existsSync(shellPath)) return null;
  const home = process.env.HOME ?? "";
  const rcFile = home ? `${home}/.${name}rc` : null;
  return { shell: shellPath, rcFile };
}

/**
 * Resolve the shell and rc file to use for worker pane launch.
 *
 * Priority:
 *   1. MSYS2/Windows → /bin/sh (no rcFile)
 *   2. shellPath (from $SHELL) if zsh or bash and binary exists
 *   3. ZSH candidates
 *   4. BASH candidates
 *   5. Fallback: /bin/sh
 */
export function buildWorkerLaunchSpec(shellPath?: string): WorkerLaunchSpec {
  // MSYS2 / Windows: short-circuit to /bin/sh
  if (isUnixLikeOnWindows()) {
    return { shell: "/bin/sh", rcFile: null };
  }

  // Try user's preferred shell if it's supported (zsh or bash)
  const preferred = resolveSupportedShellAffinity(shellPath);
  if (preferred) return preferred;

  // Try zsh candidates
  const home = process.env.HOME ?? "";
  const zshRc = home ? `${home}/.zshrc` : null;
  const zsh = resolveShellFromCandidates(ZSH_CANDIDATES, zshRc ?? "");
  if (zsh) return { shell: zsh.shell, rcFile: zshRc };

  // Try bash candidates
  const bashRc = home ? `${home}/.bashrc` : null;
  const bash = resolveShellFromCandidates(BASH_CANDIDATES, bashRc ?? "");
  if (bash) return { shell: bash.shell, rcFile: bashRc };

  // Final fallback
  return { shell: "/bin/sh", rcFile: null };
}

function commandFingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export function redactBoundedDiagnostic(
  error: unknown,
  maxLength = 240,
): string {
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = raw
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 <redacted>")
    .replace(
      /("--?[A-Za-z0-9_-]*(?:api[-_]?key|token|secret|password|credential|auth)[A-Za-z0-9_-]*"\s*,\s*)"(?:[^"\\]|\\.)*"/gi,
      '$1"<redacted>"',
    )
    .replace(
      /("[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIALS?)[A-Za-z0-9_]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
      '$1"<redacted>"',
    )
    .replace(
      /(--?[A-Za-z0-9_-]*(?:api[-_]?key|token|secret|password|credential|auth)[A-Za-z0-9_-]*)(?:=|\s+)(?:'[^']*'|"[^"]*"|\S+)/gi,
      "$1=<redacted>",
    )
    .replace(
      // Shell-quoted runs can nest (`'"'"'`), so consume quoted segments and
      // plain characters until the token ends; a quoted alternative alone
      // stops at the first closing quote and leaks the rest of the value.
      /\b[A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIALS?)[A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s;])+/gi,
      "<redacted>",
    )
    .replace(/\s+/g, " ")
    .trim();
  return redacted.length > maxLength
    ? `${redacted.slice(0, maxLength)}…`
    : redacted;
}

function logWorkerSpawnDiagnostic(message: string): void {
  process.stderr.write(`[team/tmux-session] ${message}\n`);
}

export function paneCurrentCommandLooksReady(command: string): boolean {
  const normalized = basename(command.replace(/\\/g, "/"))
    .replace(/\.(exe|cmd|bat)$/i, "")
    .toLowerCase();
  // Any shell missing here is taken for a running provider by paneProviderRunning,
  // so keep the common POSIX and tcsh-family shells in this list.
  return (
    SUPPORTED_POSIX_SHELLS.has(normalized) ||
    [
      "cmd",
      "powershell",
      "pwsh",
      "nu",
      "elvish",
      "dash",
      "ash",
      "mksh",
      "yash",
      "csh",
      "tcsh",
    ].includes(normalized)
  );
}

async function getPaneCurrentCommandStatus(
  paneId: string,
  tmuxServerIdentity?: TmuxServerIdentity,
): Promise<{ dead: boolean; command: string } | null> {
  try {
    const args = [
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{pane_dead} #{pane_current_command}",
    ];
    const result = await tmuxCmdAsync(
      tmuxServerIdentity ? tmuxArgsForIdentity(tmuxServerIdentity, args) : args,
      { timeout: 1_000, ...(tmuxServerIdentity ? { stripTmux: true } : {}) },
    );
    const status = result.stdout.trim();
    const [dead, ...commandParts] = status.split(/\s+/);
    return { dead: dead === "1", command: commandParts.join(" ") };
  } catch {
    return null;
  }
}

function paneCurrentCommandLooksSubmitted(command: string): boolean {
  return command.length > 0 && !paneCurrentCommandLooksReady(command);
}

export interface WaitForShellReadyOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  tmuxServerIdentity?: TmuxServerIdentity;
}

const DECIMAL_INTEGER_TEXT =
  /^(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

function parseExactInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const negative = trimmed.startsWith("-");
  const magnitude =
    negative || trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
  const match = DECIMAL_INTEGER_TEXT.exec(magnitude);
  if (!match) return null;
  const integerDigits = match[1] ?? "";
  const fractionDigits = match[2] ?? match[3] ?? "";
  const exponent = match[4] === undefined ? 0 : Number(match[4]);
  const shift = fractionDigits.length - exponent;
  if (shift > 0) {
    const significand = integerDigits + fractionDigits;
    if (/[1-9]/.test(significand)) {
      const trailingZeros =
        significand.length - significand.replace(/0+$/, "").length;
      if (trailingZeros < shift) return null;
    }
  }
  const parsed = (negative ? -1 : 1) * Number(magnitude);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function resolveTeamShellReadyTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  explicitTimeoutMs?: number,
): number {
  if (Number.isFinite(explicitTimeoutMs) && (explicitTimeoutMs ?? 0) > 0) {
    return Number(explicitTimeoutMs);
  }
  const raw = env.OMC_TEAM_SHELL_READY_TIMEOUT_MS;
  const parsed =
    raw == null || String(raw).trim() === ""
      ? null
      : parseExactInteger(String(raw));
  return parsed !== null && parsed > 0 ? parsed : 5_000;
}

async function waitForShellReady(
  paneId: string,
  opts: WaitForShellReadyOptions = {},
): Promise<boolean> {
  if (isCmuxSurfaceTarget(paneId) || isHerdrPaneId(paneId)) return true;
  if (!opts.tmuxServerIdentity) return false;
  if (
    !isValidTmuxServerIdentity(opts.tmuxServerIdentity) ||
    (await observeTmuxServerIdentity(opts.tmuxServerIdentity)) !== "matching"
  )
    return false;
  const timeoutMs = resolveTeamShellReadyTimeoutMs(process.env, opts.timeoutMs);
  const pollIntervalMs =
    Number.isFinite(opts.pollIntervalMs) && (opts.pollIntervalMs ?? 0) > 0
      ? Number(opts.pollIntervalMs)
      : 50;

  const deadline = Date.now() + timeoutMs;
  let lastStatus = "";
  while (Date.now() < deadline) {
    const status = await getPaneCurrentCommandStatus(
      paneId,
      opts.tmuxServerIdentity,
    );
    if (status) {
      lastStatus = `${status.dead ? "1" : "0"} ${status.command}`.trim();
      if (status.dead) return false;
      if (paneCurrentCommandLooksReady(status.command)) {
        return true;
      }
    }
    await sleep(pollIntervalMs);
  }

  logWorkerSpawnDiagnostic(
    `worker shell readiness timed out pane=${safePaneDiagnosticToken(paneId)} timeoutMs=${timeoutMs} ` +
      `lastStatus=${JSON.stringify(redactBoundedDiagnostic(lastStatus, 128))}`,
  );
  return false;
}

async function verifyWorkerStartCommandDelivered(
  paneId: string,
  startCmd: string,
  tmuxServerIdentity?: TmuxServerIdentity,
): Promise<boolean> {
  if (isCmuxSurfaceTarget(paneId) || isHerdrPaneId(paneId)) return true;
  if (!tmuxServerIdentity) return false;
  const expected = normalizeTmuxCapture(startCmd);
  const compactExpected = normalizeTmuxCaptureForDelivery(startCmd);
  for (let attempt = 1; attempt <= 5; attempt++) {
    const captured = await capturePaneAsync(paneId, {
      joinWrappedLines: true,
      tmuxServerIdentity,
    });
    const normalizedCaptured = normalizeTmuxCapture(captured);
    if (normalizedCaptured.includes(expected)) {
      return true;
    }
    if (
      compactExpected.length > 0 &&
      normalizeTmuxCaptureForDelivery(captured).includes(compactExpected)
    ) {
      return true;
    }
    await sleep(50);
  }
  return false;
}

export function resolveTeamStartSubmitTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  explicitTimeoutMs?: number,
): number {
  if (Number.isFinite(explicitTimeoutMs) && (explicitTimeoutMs ?? 0) > 0) {
    return Number(explicitTimeoutMs);
  }
  const raw = env.OMC_TEAM_START_SUBMIT_TIMEOUT_MS;
  const parsed =
    raw == null || String(raw).trim() === ""
      ? null
      : parseExactInteger(String(raw));
  return parsed !== null && parsed > 0 ? parsed : 8_000;
}

interface WorkerStartSubmitVerificationOptions {
  timeoutMs?: number;
  initialPollIntervalMs?: number;
  maxPollIntervalMs?: number;
  tmuxServerIdentity?: TmuxServerIdentity;
}

async function verifyWorkerStartCommandSubmitted(
  paneId: string,
  startCmd: string,
  opts: WorkerStartSubmitVerificationOptions = {},
): Promise<boolean> {
  if (isCmuxSurfaceTarget(paneId) || isHerdrPaneId(paneId)) return true;
  if (!opts.tmuxServerIdentity) return false;
  const expected = normalizeTmuxCapture(startCmd);
  const compactExpected = normalizeTmuxCaptureForDelivery(startCmd);
  const timeoutMs = resolveTeamStartSubmitTimeoutMs(
    process.env,
    opts.timeoutMs,
  );
  const maxPollIntervalMs =
    Number.isFinite(opts.maxPollIntervalMs) && (opts.maxPollIntervalMs ?? 0) > 0
      ? Number(opts.maxPollIntervalMs)
      : 500;
  let pollIntervalMs =
    Number.isFinite(opts.initialPollIntervalMs) &&
    (opts.initialPollIntervalMs ?? 0) > 0
      ? Number(opts.initialPollIntervalMs)
      : 50;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const captured = await capturePaneAsync(paneId, {
      joinWrappedLines: true,
      tmuxServerIdentity: opts.tmuxServerIdentity,
    });
    const normalizedCaptured = normalizeTmuxCapture(captured);
    const commandStillBuffered =
      normalizedCaptured.includes(expected) ||
      (compactExpected.length > 0 &&
        normalizeTmuxCaptureForDelivery(captured).includes(compactExpected));
    if (!commandStillBuffered) {
      return true;
    }
    const status = await getPaneCurrentCommandStatus(
      paneId,
      opts.tmuxServerIdentity,
    );
    if (status?.dead) {
      return false;
    }
    if (status && paneCurrentCommandLooksSubmitted(status.command)) {
      return true;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingMs));
    pollIntervalMs = Math.min(
      Math.max(pollIntervalMs * 2, pollIntervalMs + 1),
      maxPollIntervalMs,
    );
  }
  return false;
}

export interface WorkerPaneShell {
  /** Shell command argv appended to new-session/new-window/split-window. */
  args: string[];
  /** Private file carrying passthrough values; the pane shell sources and deletes it. */
  envFile: string | null;
}

/**
 * Write passthrough values to a private file (0700 dir, 0600 file) so they never
 * appear in argv, `ps`, or tmux's pane_start_command (#4230).
 */
function writePaneEnvFile(values: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), "omc-pane-env-"));
  const file = join(directory, "env");
  const body = Object.entries(values)
    .map(([key, value]) => `export ${key}=${shellQuote(value)}\n`)
    .join("");
  writeFileSync(file, body, { mode: 0o600, flag: "wx" });
  return file;
}

/** Remove a pane env file whose pane was never created. */
function discardPaneEnvFile(envFile: string | null): void {
  if (!envFile) return;
  rmSync(dirname(envFile), { recursive: true, force: true });
}

export function workerPaneShellCommand(): WorkerPaneShell {
  if (process.platform === "win32" && !isUnixLikeOnWindows()) {
    return { args: [getDefaultShell()], envFile: null };
  }
  if (process.platform === "win32") return { args: [], envFile: null };

  // tmux can retain the full environment from when its server was started.
  // Start pane shells from the worker-launch baseline while preserving the
  // terminal and pane identity needed by interactive and nested team commands.
  const shell = getDefaultShell();
  const baseline = buildProviderEnvironment({ SHELL: shell });
  // OMC_TEAM_WORKER_ENV_PASSTHROUGH values are often credentials. Only the
  // fixed baseline goes inline; passthrough values travel through a private
  // file that the pane shell sources and removes before exec'ing the login shell.
  const inline = buildProviderEnvironment(
    { SHELL: shell },
    process.env,
    process.platform,
    [],
  );
  const passthrough = Object.fromEntries(
    Object.entries(baseline).filter(([key, value]) => inline[key] !== value),
  );
  const inheritedPaneEnvironment = [
    "TERM",
    "COLORTERM",
    "TMUX",
    "TMUX_PANE",
    "TMUX_TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
  ].map((key) => `${key}="$${key}"`);
  const inlineAssignments = Object.entries(inline).map(
    ([key, value]) => `${key}=${shellQuote(value)}`,
  );
  if (Object.keys(passthrough).length === 0) {
    const command = [
      "/usr/bin/env",
      "-i",
      ...inlineAssignments,
      ...inheritedPaneEnvironment,
      shellQuote(shell),
      "-l",
    ].join(" ");
    return { args: [command], envFile: null };
  }
  const envFile = writePaneEnvFile(passthrough);
  const bootstrap =
    '. "$OMC_PANE_ENV_FILE" && rm -rf -- "${OMC_PANE_ENV_FILE%/*}" && unset OMC_PANE_ENV_FILE && exec "$SHELL" -l';
  const command = [
    "/usr/bin/env",
    "-i",
    ...inlineAssignments,
    `OMC_PANE_ENV_FILE=${shellQuote(envFile)}`,
    ...inheritedPaneEnvironment,
    "/bin/sh",
    "-c",
    shellQuote(bootstrap),
  ].join(" ");
  return { args: [command], envFile };
}

/**
 * Run a pane-creating tmux command. A pane env file is the pane's to consume
 * once tmux may have created it; only a command known not to have run discards it.
 */
async function runPaneCreationCommand(
  identity: TmuxServerIdentity,
  nativeCommand: string,
  target: string | undefined,
  paneShell: WorkerPaneShell,
  resourceFields: 3 | 4,
): ReturnType<typeof runGuardedNativeTmuxCommand> {
  let result: Awaited<ReturnType<typeof runGuardedNativeTmuxCommand>>;
  try {
    result = await runGuardedNativeTmuxCreationCommand(
      identity,
      nativeCommand,
      target,
      resourceFields,
    );
  } catch (error) {
    discardPaneEnvFile(paneShell.envFile);
    throw error;
  }
  if (result.outcome === "not_executed") discardPaneEnvFile(paneShell.envFile);
  return result;
}

function escapeForCmdSet(value: string): string {
  return value.replace(/(["%])/g, "$1$1");
}

function assertSafeCmdValue(value: string): void {
  if (/[\r\n\0]/.test(value))
    throw new Error("Invalid Windows command value: contains CR, LF, or NUL");
}

function shellNameFromPath(shellPath: string): string {
  const shellName = basename(shellPath.replace(/\\/g, "/"));
  return shellName.replace(/\.(exe|cmd|bat)$/i, "");
}
function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

function assertSafeEnvKey(key: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new Error(`Invalid environment key: "${key}"`);
  }
}

const DANGEROUS_LAUNCH_BINARY_CHARS = /[;&|`$()<>\n\r\t\0]/;

function isAbsoluteLaunchBinaryPath(value: string): boolean {
  return isAbsolute(value) || win32.isAbsolute(value);
}

function assertSafeLaunchBinary(launchBinary: string): void {
  if (launchBinary.trim().length === 0) {
    throw new Error("Invalid launchBinary: value cannot be empty");
  }
  if (launchBinary !== launchBinary.trim()) {
    throw new Error(
      "Invalid launchBinary: value cannot have leading/trailing whitespace",
    );
  }
  if (DANGEROUS_LAUNCH_BINARY_CHARS.test(launchBinary)) {
    throw new Error(
      "Invalid launchBinary: contains dangerous shell metacharacters",
    );
  }
  if (/\s/.test(launchBinary) && !isAbsoluteLaunchBinaryPath(launchBinary)) {
    throw new Error("Invalid launchBinary: paths with spaces must be absolute");
  }
}

function getLaunchWords(config: WorkerPaneConfig): string[] {
  if (config.launchBinary) {
    assertSafeLaunchBinary(config.launchBinary);
    return [config.launchBinary, ...(config.launchArgs ?? [])];
  }
  if (config.launchCmd) {
    throw new Error(
      "launchCmd is deprecated and has been removed for security reasons. " +
        "Use launchBinary + launchArgs instead.",
    );
  }
  throw new Error(
    "Missing worker launch command. Provide launchBinary or launchCmd.",
  );
}

// Variables that point a CLI at the home of a role's account (CODEX_HOME). They are exported again after the login shell and the rc file.
const CLI_HOME_VARIABLES = new Set<string>(
  Object.values(CLI_HOME_VARIABLE_BY_PROVIDER).filter((name): name is string => name !== undefined),
);

export function buildWorkerStartCommand(
  config: WorkerPaneConfig,
  authorityDigest?: string,
): string {
  const shell = getDefaultShell();
  const launchSpec = buildWorkerLaunchSpec(process.env.SHELL);
  const providerLaunchWords = getLaunchWords(config);
  const launchWords = config.launchAttempt
    ? [
        process.execPath,
        config.launchAttempt.runtimeCliPath,
        "--worker-launch",
        // A container worker can rewrite the descriptor file; this command line it cannot.
        ...(authorityDigest ? [authorityDigest] : []),
      ]
    : providerLaunchWords;
  const envVars = config.launchAttempt
    ? {
        // Supervised launches carry the attempt-owned bootstrap descriptor by
        // path (never inline): secrets stay out of the process list and tmux
        // scrollback, and the delivered command stays small. The runtime CLI
        // validates and consumes the descriptor before running the provider.
        // Team identity (team_name, worker_name, provider, instance_id) is read
        // from the descriptor, not from environment vars, keeping the typed
        // command under 1024 bytes even with long cwd paths.
        OMC_WORKER_LAUNCH_SPEC_FILE:
          config.launchAttempt.bootstrapDescriptorPath,
      }
    : config.envVars;
  const shouldSourceRc = process.env.OMC_TEAM_NO_RC !== "1";

  if (process.platform === "win32" && !isUnixLikeOnWindows()) {
    const windowsEnvVars = { ...envVars };
    if (windowsEnvVars.OMC_WORKER_LAUNCH_SPEC) {
      windowsEnvVars.OMC_WORKER_LAUNCH_SPEC_B64 = Buffer.from(
        windowsEnvVars.OMC_WORKER_LAUNCH_SPEC,
        "utf8",
      ).toString("base64");
      delete windowsEnvVars.OMC_WORKER_LAUNCH_SPEC;
    }
    if (windowsEnvVars.OMC_RECOVERY_GATE_SPEC) {
      windowsEnvVars.OMC_RECOVERY_GATE_SPEC_B64 = Buffer.from(
        windowsEnvVars.OMC_RECOVERY_GATE_SPEC,
        "utf8",
      ).toString("base64");
      delete windowsEnvVars.OMC_RECOVERY_GATE_SPEC;
    }
    // cmd.exe searches the cwd (the repo) before PATH; a caller value never turns that back on.
    const envPrefix = [
      'set "NoDefaultCurrentDirectoryInExePath=1"',
      ...Object.entries(windowsEnvVars)
        .filter(
          ([key]) => key.toUpperCase() !== "NODEFAULTCURRENTDIRECTORYINEXEPATH",
        )
        .map(([key, value]) => {
          assertSafeEnvKey(key);
          assertSafeCmdValue(value);
          return `set "${key}=${escapeForCmdSet(value)}"`;
        }),
    ].join(" && ");
    const launch = launchWords
      .map((part) => {
        assertSafeCmdValue(part);
        return `"${escapeForCmdSet(part)}"`;
      })
      .join(" ");
    const cmdBody = envPrefix ? `${envPrefix} && ${launch}` : launch;
    return `${shell} /d /s /c "${cmdBody}" & exit /b`;
  }

  const envAssignments = Object.entries(envVars).map(([key, value]) => {
    assertSafeEnvKey(key);
    return `${key}=${shellEscape(value)}`;
  });
  const shellName = shellNameFromPath(shell) || "bash";
  const isFish = shellName === "fish";
  const execArgsCommand = isFish ? "exec $argv" : 'exec "$@"';
  let rcFile = (launchSpec.shell === shell ? launchSpec.rcFile : null) ?? "";
  if (!rcFile && process.env.HOME) {
    rcFile = isFish
      ? `${process.env.HOME}/.config/fish/config.fish`
      : `${process.env.HOME}/.${shellName}rc`;
  }
  const sourceRc = shouldSourceRc && rcFile
    ? isFish
      ? `test -f ${shellEscape(rcFile)}; and source ${shellEscape(rcFile)}`
      : `[ -f ${shellEscape(rcFile)} ] && . ${shellEscape(rcFile)}`
    : "";
  // The env prefix runs before the login shell and the rc file, which can export the same variable again. The account home of the
  // role is therefore exported after them, so the worker runs on the account the team configuration names.
  const cliHomeExports = Object.entries(envVars)
    .filter(([key]) => CLI_HOME_VARIABLES.has(key))
    .map(([key, value]) =>
      isFish ? `set -gx ${key} ${shellEscape(value)}` : `export ${key}=${shellEscape(value)}`,
    );
  const script = [sourceRc, ...cliHomeExports, execArgsCommand].filter((part) => part !== "").join("; ");
  const shellFlags = isFish ? ["-l", "-c"] : ["-lc"];
  return [
    shellEscape("env"),
    ...envAssignments,
    ...[shell, ...shellFlags, script, "--", ...launchWords].map(shellEscape),
  ].join(" ");
}

/** Validate tmux is available. Throws with install instructions if not. */
export function validateTmux(hasTmuxContext = false): void {
  if (hasTmuxContext) {
    return;
  }
  try {
    tmuxShell("-V", { stripTmux: true, timeout: 5000, stdio: "pipe" });
  } catch {
    throw new Error(
      "tmux is not available. Install it:\n" +
        "  macOS: brew install tmux\n" +
        "  Ubuntu/Debian: sudo apt-get install tmux\n" +
        "  Fedora: sudo dnf install tmux\n" +
        "  Arch: sudo pacman -S tmux\n" +
        "  Windows: winget install psmux",
    );
  }
}

/** Build session name: "omc-team-{teamName}-{workerName}" */
export function sessionName(teamName: string, workerName: string): string {
  return `${TMUX_SESSION_PREFIX}-${sanitizeName(teamName)}-${sanitizeName(workerName)}`;
}

/** @deprecated Use isWorkerAlive() with pane ID instead */
/** Check if a session exists */
export function isSessionAlive(teamName: string, workerName: string): boolean {
  const name = sessionName(teamName, workerName);
  try {
    tmuxExec(["has-session", "-t", name], {
      stripTmux: true,
      stdio: "pipe",
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

/** List all active worker sessions for a team */
export function listActiveSessions(teamName: string): string[] {
  const prefix = `${TMUX_SESSION_PREFIX}-${sanitizeName(teamName)}-`;
  try {
    // Use shell execution for format strings containing #{} to prevent
    // MSYS2/Git Bash from stripping curly braces in execFileSync args.
    // All arguments here are hardcoded constants, not user input.
    const output = tmuxShell("list-sessions -F '#{session_name}'", {
      timeout: 5000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return output
      .trim()
      .split("\n")
      .filter((s) => s.startsWith(prefix))
      .map((s) => s.slice(prefix.length));
  } catch {
    return [];
  }
}

/**
 * Create a tmux team topology for a team leader/worker layout.
 *
 * When running inside a classic tmux session, creates splits in the CURRENT
 * window so panes appear immediately in the user's view. When options.newWindow
 * is true, creates a detached dedicated tmux window first and then splits worker
 * panes there.
 *
 * When running inside cmux (CMUX_SURFACE_ID without TMUX), creates native
 * cmux splits from the current surface. When running in a plain terminal, falls
 * back to a detached tmux session. Returns sessionName in "session:window" form
 * for tmux and "cmux:<workspace>" form for cmux.
 *
 * Layout: leader pane on the left, worker panes stacked vertically on the right.
 * IMPORTANT: Uses pane IDs (%N format) not pane indices for stable targeting.
 */
/**
 * Split a new worker pane off `splitTarget`, honoring the active multiplexer.
 *
 * Under cmux a worker MUST be a native cmux surface (UUID), not a tmux pane id
 * (`%N`). Otherwise spawnWorkerInPane()/waitForShellReady() classify the worker
 * as a tmux pane, poll tmux for shell readiness, and time out after 5s with
 * `worker_start_shell_not_ready` — abandoning the worker's git worktree.
 * createTeamSession() already branches this way for panes created up front; the
 * on-demand worker spawns in both team runtimes must do the same. (#3267)
 */
export interface WorkerPaneSplitEvidence {
  commandSucceeded: boolean;
  provider: TeamPaneProvider;
  splitTarget: string;
  direction: "right" | "down";
  rawOutput: string;
  stderr: string;
  paneId: string | null;
  /** Present only when the split was created on tmux. */
  tmuxServerIdentity?: TmuxServerIdentity;
}

export interface WorkerPaneOwnership {
  provider: WorkerPaneSplitEvidence["provider"];
  providerTarget: string;
  paneId: string;
  splitTarget: string;
  leaderPaneId: string;
  reservedPaneIds: readonly string[];
  source: "split" | "adopted";
  /** Required for tmux ownership; absent for CMUX surfaces. */
  tmuxServerIdentity?: TmuxServerIdentity;
}

export type WorkerPaneOwnershipResult =
  | { ok: true; ownership: WorkerPaneOwnership }
  | {
      ok: false;
      reason:
        | "split_failed"
        | "pane_id_missing"
        | "pane_id_malformed"
        | "leader_alias"
        | "split_target_alias"
        | "reserved_worker_alias"
        | "pane_foreign"
        | "pane_membership_unavailable"
        | "tmux_server_identity_missing"
        | "tmux_server_identity_mismatch"
        | "tmux_server_identity_unknown";
    };

export interface StartupPaneContext {
  ownership: WorkerPaneOwnership;
  attempt: WorkerLaunchAttempt;
  provider: CliAgentType;
}

function paneIdentityIsProviderNative(
  provider: WorkerPaneSplitEvidence["provider"],
  paneId: string,
): boolean {
  if (provider === "tmux") return /^%\d+$/.test(paneId);
  if (provider === "herdr") return isHerdrPaneId(paneId);
  return (
    paneId.length <= 256 &&
    !paneId.startsWith("%") &&
    !isHerdrPaneId(paneId) &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(paneId)
  );
}

function sameTmuxServerIdentity(
  left: TmuxServerIdentity | undefined,
  right: TmuxServerIdentity | undefined,
): boolean {
  return Boolean(
    left &&
    right &&
    left.socket_path === right.socket_path &&
    left.server_pid === right.server_pid &&
    left.process_started_at === right.process_started_at,
  );
}

export function proveWorkerPaneOwnership(
  evidence: WorkerPaneSplitEvidence,
  constraints: {
    providerTarget: string;
    leaderPaneId: string;
    reservedPaneIds: readonly string[];
    requireNewFromSplitTarget?: boolean;
    tmuxServerIdentity?: TmuxServerIdentity;
  },
): WorkerPaneOwnershipResult {
  if (!evidence.commandSucceeded) return { ok: false, reason: "split_failed" };
  if (
    evidence.provider === "tmux" &&
    !isValidTmuxServerIdentity(evidence.tmuxServerIdentity)
  ) {
    return { ok: false, reason: "tmux_server_identity_missing" };
  }
  if (
    evidence.provider === "tmux" &&
    constraints.tmuxServerIdentity &&
    !sameTmuxServerIdentity(
      evidence.tmuxServerIdentity,
      constraints.tmuxServerIdentity,
    )
  ) {
    return { ok: false, reason: "tmux_server_identity_mismatch" };
  }
  if (!evidence.paneId) return { ok: false, reason: "pane_id_missing" };
  if (!paneIdentityIsProviderNative(evidence.provider, evidence.paneId))
    return { ok: false, reason: "pane_id_malformed" };
  if (evidence.paneId === constraints.leaderPaneId)
    return { ok: false, reason: "leader_alias" };
  if (
    constraints.requireNewFromSplitTarget !== false &&
    evidence.paneId === evidence.splitTarget
  ) {
    return { ok: false, reason: "split_target_alias" };
  }
  if (constraints.reservedPaneIds.includes(evidence.paneId))
    return { ok: false, reason: "reserved_worker_alias" };
  return {
    ok: true,
    ownership: {
      provider: evidence.provider,
      providerTarget: constraints.providerTarget,
      paneId: evidence.paneId,
      splitTarget: evidence.splitTarget,
      leaderPaneId: constraints.leaderPaneId,
      reservedPaneIds: [...constraints.reservedPaneIds],
      source: "split",
      ...(evidence.provider === "tmux" && evidence.tmuxServerIdentity
        ? { tmuxServerIdentity: { ...evidence.tmuxServerIdentity } }
        : {}),
    },
  };
}

export async function adoptWorkerPaneOwnership(input: {
  provider: WorkerPaneSplitEvidence["provider"];
  providerTarget: string;
  paneId: string;
  leaderPaneId: string;
  reservedPaneIds: readonly string[];
  dependencies?: MailboxTargetOwnershipDependencies;
  tmuxServerIdentity?: TmuxServerIdentity;
  serverIdentityDependencies?: TmuxServerIdentityDependencies;
}): Promise<WorkerPaneOwnershipResult> {
  if (
    input.provider === "tmux" &&
    !isValidTmuxServerIdentity(input.tmuxServerIdentity)
  ) {
    return { ok: false, reason: "tmux_server_identity_missing" };
  }
  if (input.provider === "tmux") {
    const serverState = await observeTmuxServerIdentity(
      input.tmuxServerIdentity!,
      input.serverIdentityDependencies,
    );
    if (serverState !== "matching") {
      return { ok: false, reason: "tmux_server_identity_unknown" };
    }
  }
  const proved = proveWorkerPaneOwnership(
    {
      commandSucceeded: true,
      provider: input.provider,
      splitTarget: "",
      direction: "right",
      rawOutput: "",
      stderr: "",
      paneId: input.paneId,
      ...(input.provider === "tmux"
        ? { tmuxServerIdentity: input.tmuxServerIdentity }
        : {}),
    },
    {
      providerTarget: input.providerTarget,
      leaderPaneId: input.leaderPaneId,
      reservedPaneIds: input.reservedPaneIds,
      requireNewFromSplitTarget: false,
      ...(input.provider === "tmux"
        ? { tmuxServerIdentity: input.tmuxServerIdentity }
        : {}),
    },
  );
  if (!proved.ok) return proved;
  const membershipDependencies =
    input.dependencies ?? defaultMailboxTargetOwnershipDependencies;
  const dependenciesWithIdentityProbe = input.serverIdentityDependencies
    ? {
        ...membershipDependencies,
        serverIdentityDependencies: input.serverIdentityDependencies,
      }
    : membershipDependencies;
  const target = {
    provider: input.provider,
    providerTarget: input.providerTarget,
    recipient: "worker",
    recipientRole: "worker",
    paneId: input.paneId,
    ...(input.provider === "tmux"
      ? { tmuxServerIdentity: input.tmuxServerIdentity }
      : {}),
  } as MailboxNotificationTarget;
  const membership =
    input.provider === "cmux"
      ? await verifyCmuxTargetOwnershipWithRetry(
          target,
          dependenciesWithIdentityProbe,
        )
      : await verifyTeamTargetOwnership(target, dependenciesWithIdentityProbe);
  if (membership.kind === "foreign")
    return { ok: false, reason: "pane_foreign" };
  if (membership.kind !== "owned")
    return { ok: false, reason: "pane_membership_unavailable" };
  return {
    ok: true,
    ownership: { ...proved.ownership, source: "adopted" },
  };
}

export async function workerPaneBelongsToProviderTarget(
  input: {
    provider: WorkerPaneSplitEvidence["provider"];
    providerTarget: string;
    paneId: string;
    tmuxServerIdentity?: TmuxServerIdentity;
    dependencies?: MailboxTargetOwnershipDependencies;
  },
  dependencies: MailboxTargetOwnershipDependencies = input.dependencies ??
    defaultMailboxTargetOwnershipDependencies,
): Promise<boolean> {
  const target = {
    provider: input.provider,
    providerTarget: input.providerTarget,
    recipient: "worker",
    recipientRole: "worker",
    paneId: input.paneId,
    ...(input.provider === "tmux"
      ? { tmuxServerIdentity: input.tmuxServerIdentity }
      : {}),
  } as MailboxNotificationTarget;
  const membership =
    input.provider === "cmux"
      ? await verifyCmuxTargetOwnershipWithRetry(target, dependencies)
      : await verifyTeamTargetOwnership(target, dependencies);
  return membership.kind === "owned";
}

/** Owned variant of pane membership; tmux queries never reconnect by name. */
export async function workerPaneBelongsToOwnedProviderTarget(input: {
  provider: WorkerPaneSplitEvidence["provider"];
  providerTarget: string;
  paneId: string;
  tmuxServerIdentity?: TmuxServerIdentity;
  dependencies?: MailboxTargetOwnershipDependencies;
  serverIdentityDependencies?: TmuxServerIdentityDependencies;
}): Promise<boolean> {
  if (input.provider !== "tmux")
    return workerPaneBelongsToProviderTarget(input);
  if (!isValidTmuxServerIdentity(input.tmuxServerIdentity)) return false;
  if (
    (await observeTmuxServerIdentity(
      input.tmuxServerIdentity,
      input.serverIdentityDependencies,
    )) !== "matching"
  ) {
    return false;
  }
  const base = input.dependencies ?? defaultMailboxTargetOwnershipDependencies;
  const dependencies = input.serverIdentityDependencies
    ? { ...base, serverIdentityDependencies: input.serverIdentityDependencies }
    : base;
  return workerPaneBelongsToProviderTarget(input, dependencies);
}

export async function splitTeamWorkerPaneWithEvidence(
  splitTarget: string,
  direction: "right" | "down",
  cwd: string,
  provider: WorkerPaneSplitEvidence["provider"] = isCmuxContext()
    ? "cmux"
    : "tmux",
  tmuxServerIdentity?: TmuxServerIdentity,
  serverIdentityDependencies?: TmuxServerIdentityDependencies,
  herdrWorkspaceId?: string,
): Promise<WorkerPaneSplitEvidence> {
  try {
    if (provider === "herdr") {
      const workspaceId =
        herdrWorkspaceId ||
        (isHerdrPaneId(splitTarget)
          ? herdrWorkspaceIdFromPaneId(splitTarget)
          : null);
      if (!workspaceId) {
        return {
          commandSucceeded: false,
          provider,
          splitTarget,
          direction,
          rawOutput: "",
          stderr: "herdr_workspace_unknown",
          paneId: null,
        };
      }
      const tab = await herdrCreateWorkerTab(workspaceId, cwd, `worker-split`);
      return {
        commandSucceeded: true,
        provider,
        splitTarget,
        direction,
        rawOutput: tab.paneId,
        stderr: "",
        paneId: tab.paneId,
      };
    }
    if (provider === "cmux") {
      const splitResult = await cmuxSplitSurface(splitTarget, direction, cwd);
      return {
        commandSucceeded: true,
        provider,
        splitTarget,
        direction,
        rawOutput: splitResult.stdout,
        stderr: splitResult.stderr,
        paneId: splitResult.paneId,
      };
    }
    // Extending an existing team must carry its persisted server binding.
    // Never recapture the ambient/default server here: after a restart that
    // could silently bind the split to an unrelated incarnation.
    const identity = tmuxServerIdentity;
    if (!identity) {
      return {
        commandSucceeded: false,
        provider,
        splitTarget,
        direction,
        rawOutput: "",
        stderr: "tmux_server_identity_unknown",
        paneId: null,
      };
    }
    const state = await observeTmuxServerIdentity(
      identity,
      serverIdentityDependencies,
    );
    if (state !== "matching") {
      return {
        commandSucceeded: false,
        provider,
        splitTarget,
        direction,
        rawOutput: "",
        stderr: `tmux_server_identity_${state}`,
        paneId: null,
        tmuxServerIdentity: identity,
      };
    }
    const splitType = direction === "right" ? "-h" : "-v";
    const splitPaneShell = workerPaneShellCommand();
    const splitArgs = [
      "split-window",
      splitType,
      "-t",
      splitTarget,
      "-d",
      "-P",
      "-F",
      "#{pane_id}\t#{socket_path}\t#{pid}",
      "-c",
      tmuxFormatEscape(cwd),
      ...splitPaneShell.args,
    ];
    const splitResult = await runPaneCreationCommand(
      identity,
      tmuxCommandString(splitArgs),
      splitTarget,
      splitPaneShell,
      3,
    );
    const parsed =
      splitResult.outcome === "executed"
        ? parseTmuxCreationRecord(
            splitResult.stdout,
            3,
            serverIdentityDependencies?.processIdentity ??
              currentStrictProcessStartIdentity,
            identity,
          )
        : null;
    const associatedIdentity = parsed?.identity;
    const identityMatches = Boolean(
      associatedIdentity &&
      sameTmuxServerIdentity(associatedIdentity, identity),
    );
    const revalidated =
      identityMatches &&
      (await observeTmuxServerIdentity(
        identity,
        serverIdentityDependencies,
      )) === "matching";
    return {
      commandSucceeded: splitResult.outcome === "executed" && revalidated,
      provider,
      splitTarget,
      direction,
      rawOutput: splitResult.stdout,
      stderr: splitResult.stderr,
      paneId: revalidated ? parsed!.paneId : null,
      tmuxServerIdentity: revalidated ? { ...identity } : undefined,
    };
  } catch (error) {
    const failure = error as {
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    return {
      commandSucceeded: false,
      provider,
      splitTarget,
      direction,
      rawOutput: typeof failure.stdout === "string" ? failure.stdout : "",
      stderr:
        typeof failure.stderr === "string"
          ? failure.stderr
          : typeof failure.message === "string"
            ? failure.message
            : String(error),
      paneId: null,
    };
  }
}

/**
 * Darwin strict identity comes only from the contained-fs native addon (no
 * sysctl/ps fallback), so a missing addon is the common cause of an unavailable
 * probe there. Name it and the build command instead of a bare error code.
 */
export function strictIdentityUnavailableError(
  platform: NodeJS.Platform,
  loadNative: () => unknown = getNativeContainedFs,
): Error {
  if (platform === "darwin") {
    try {
      loadNative();
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      return new Error(`tmux_server_identity_probe_unavailable: ${detail}`, {
        cause,
      });
    }
  }
  return new Error("tmux_server_identity_probe_unavailable");
}

export async function createTeamSession(
  teamName: string,
  workerCount: number,
  cwd: string,
  options: CreateTeamSessionOptions = {},
): Promise<TeamSession> {
  const backend = resolveTeamMultiplexer(options.multiplexer);
  const herdrBackend = backend === "herdr" || backend === "herdr-core";
  const multiplexerContext = herdrBackend ? "none" : detectTeamMultiplexerContext();
  const inTmux = multiplexerContext === "tmux";
  const inCmux = multiplexerContext === "cmux";
  const useDedicatedWindow = Boolean(
    options.newWindow && inTmux && !herdrBackend,
  );
  if (multiplexerContext === "none" && !herdrBackend) {
    validateTmux();
  }
  // Every tmux-backed creation requires strict process-incarnation support
  // before it can touch a server. Native-unavailable platforms must not leave
  // an empty private server held without an ownership token. CMUX has its own
  // provider identity and is intentionally excluded.
  if (!inCmux && !herdrBackend) {
    // A plugin install has no native addon on macOS: native/*.node is git-ignored and npm postinstall does not run.
    // Build it before the strict identity probe refuses, so omc team works without a prior omc setup.
    ensureContainedFsAddon(getPackageDir(), (message) => console.error(message));
    if (!currentStrictProcessStartIdentity()) {
      throw strictIdentityUnavailableError(process.platform);
    }
  }
  let tmuxServerIdentity: TmuxServerIdentity | undefined;
  let freshDetachedServerIdentity: TmuxServerIdentity | undefined;
  let freshDetachedServerStarted = false;
  let freshSocketPathForEvidence: string | undefined;
  let detachedCreationKnown = false;
  let createdDetachedSession = false;
  let createdDedicatedWindow = false;
  let createdDedicatedWindowId: string | undefined;
  // Herdr teams never touch the ambient tmux server, even when invoked inside
  // tmux: a stale TMUX variable must not block a herdr workspace.
  if (inTmux && !herdrBackend) {
    tmuxServerIdentity = (await captureTmuxServerIdentity()) ?? undefined;
    if (!tmuxServerIdentity)
      throw new Error("tmux_server_identity_unavailable");
  }

  // Prefer the invoking pane from environment to avoid focus races when users
  // switch tmux windows during startup (issue #966).
  const envPaneIdRaw = (process.env.TMUX_PANE ?? "").trim();
  const envPaneId = /^%\d+$/.test(envPaneIdRaw) ? envPaneIdRaw : "";
  let sessionAndWindow = "";
  let leaderPaneId = envPaneId;
  let sessionMode: TeamSessionMode = inTmux ? "split-pane" : "detached-session";
  const workerPaneIds: string[] = [];
  let untrackedProviderAllocation = false;

  const partialCreationSession = (
    name: string = sessionAndWindow,
    mode: TeamSessionMode = sessionMode,
  ): TeamSession => ({
    sessionName: name || (inCmux ? "cmux:unknown" : ""),
    leaderPaneId,
    workerPaneIds: [...workerPaneIds],
    sessionMode: mode,
    ...(tmuxServerIdentity
      ? { tmuxServerIdentity: { ...tmuxServerIdentity } }
      : {}),
  });

  if (backend === "herdr-core") {
    sessionAndWindow = `herdr:${await createCoreWorkspace()}`;
    leaderPaneId = "";
    sessionMode = "split-pane";
  } else if (herdrBackend) {
    // Herdr teams elect their backend from config (they are not ambient like
    // cmux): create the workspace up front; workers become tabs inside it and
    // the leader keeps its own pane wherever `omc` was invoked.
    await ensureHerdrServer();
    const workspaceId = await herdrCreateTeamWorkspace(
      cwd,
      `${TMUX_SESSION_PREFIX}-${sanitizeName(teamName)}`,
    );
    sessionAndWindow = `herdr:${workspaceId}`;
    // The Herdr leader pane must be a Herdr pane (where `omc` was invoked).
    // Never fall back to the tmux-context TMUX_PANE id: a tmux pane id in a
    // Herdr team target would misroute split targeting and ownership proofs.
    leaderPaneId = (process.env.HERDR_PANE_ID ?? "").trim();
    sessionMode = "split-pane";
  } else if (inCmux) {
    const cmuxLeaderSurface = (process.env.CMUX_SURFACE_ID ?? "").trim();
    if (!cmuxLeaderSurface) {
      throw new Error(
        "CMUX_SURFACE_ID is required to create a cmux team session",
      );
    }
    sessionAndWindow = `cmux:${process.env.CMUX_WORKSPACE_ID || "workspace"}`;
    leaderPaneId = cmuxLeaderSurface;
    sessionMode = "split-pane";
  } else if (!inTmux) {
    // A detached invocation may still find a default tmux server even when
    // TMUX is unset. Capture that server before mutating it.
    const existingDetachedIdentity =
      (await captureTmuxServerIdentity()) ?? undefined;
    let bootstrapSession: string | undefined;
    const detachedSessionName = `${TMUX_SESSION_PREFIX}-${sanitizeName(teamName)}-${Date.now().toString(36)}`;
    const partialDetachedSession = (): TeamSession => ({
      sessionName: sessionAndWindow || `${detachedSessionName}:0`,
      leaderPaneId,
      workerPaneIds: [],
      sessionMode: "detached-session",
      ...(tmuxServerIdentity
        ? { tmuxServerIdentity: { ...tmuxServerIdentity } }
        : {}),
    });
    const detachedPaneShell = workerPaneShellCommand();
    const detachedFormat =
      "#S:#{window_index}\t#{pane_id}\t#{socket_path}\t#{pid}";
    const detachedArgs = [
      "new-session",
      "-d",
      "-P",
      "-F",
      detachedFormat,
      "-s",
      detachedSessionName,
      "-c",
      tmuxFormatEscape(cwd),
      ...detachedPaneShell.args,
    ];
    const cleanupFreshDetachedServer = async (): Promise<boolean> => {
      if (!freshDetachedServerIdentity) return false;
      const result = await runGuardedNativeTmuxCommand(
        freshDetachedServerIdentity,
        "kill-server",
        detachedCreationKnown ? detachedSessionName : bootstrapSession,
      ).catch(() => ({ outcome: "unknown" as const }));
      if (result.outcome === "executed") return true;
      return (
        (await observeTmuxServerIdentity(freshDetachedServerIdentity)) ===
        "dead"
      );
    };
    const cleanupDetachedSession = async (): Promise<boolean> => {
      if (freshDetachedServerIdentity) return cleanupFreshDetachedServer();
      // An existing server cannot be cleaned by name until the creating
      // command itself returned a valid association. Unknown/false command
      // results must preserve the existing server and retain evidence.
      if (!existingDetachedIdentity || !detachedCreationKnown) return false;
      return await killTeamSession(detachedSessionName, undefined, undefined, {
        sessionMode: "detached-session",
        tmuxServerIdentity: existingDetachedIdentity,
      }).catch(() => false);
    };
    let detachedResult: {
      outcome: "executed" | "not_executed" | "unknown";
      stdout: string;
      stderr: string;
    };
    if (existingDetachedIdentity) {
      tmuxServerIdentity = existingDetachedIdentity;
      try {
        detachedResult = await runPaneCreationCommand(
          existingDetachedIdentity,
          tmuxCommandString(detachedArgs),
          undefined,
          detachedPaneShell,
          4,
        );
      } catch (error) {
        const cleaned = await cleanupDetachedSession();
        if (!cleaned) {
          throw new TeamSessionCreationError(
            `tmux_creation_cleanup_unverified:${error instanceof Error ? error.message : String(error)}`,
            partialDetachedSession(),
          );
        }
        throw error;
      }
    } else {
      // Validate guard execution before starting a private server. This must
      // happen before the keepalive queue because a missing source-runtime
      // path would otherwise leave an empty server held with exit-empty off.
      resolveTmuxServerGuardRuntime();
      // Probe availability is part of the creation contract. If the native
      // process-incarnation helper cannot produce strict evidence on this
      // host, do not start an empty server that could never be owned.
      // `start-server` exits immediately when no session keeps the server
      // alive (`exit-empty`). Keep the empty server alive within the initial
      // command queue, capture its strict identity, then guard the actual
      // resource creation against that identity.
      //
      // Darwin limits Unix socket paths to a small fixed budget. Do not append
      // the team name to the caller's often-long TMPDIR; use a short private
      // path and retain enough entropy to avoid endpoint reuse.
      freshSocketPathForEvidence = buildPrivateTmuxSocketPath();
      try {
        freshDetachedServerStarted = true;
        const options = { stripTmux: true, timeout: 5_000 };
        const keepalive = await tmuxExecAsync(
          buildDetachedTmuxServerKeepaliveArgs(freshSocketPathForEvidence),
          options,
        ).catch(async (error: unknown) => {
          // Older tmux cannot schedule a native command or run guards
          // without a target. The failed queue never disabled exit-empty.
          const stderr = String((error as { stderr?: string })?.stderr ?? "");
          if (process.platform === "win32" ||
              !/no current target|unknown option -- [Cd]|usage: run-shell/.test(stderr)) {
            throw error;
          }
          freshSocketPathForEvidence = buildPrivateTmuxSocketPath();
          bootstrapSession = `omc-bootstrap-${randomGuardMarker()}`;
          // Multiple argv entries bypass the shell and its startup files.
          return tmuxExecAsync([
            "-S", freshSocketPathForEvidence,
            "new-session", "-d", "-s", bootstrapSession, "-c", "/", "sleep", "15",
            ";", "set-option", "-g", "exit-empty", "on",
            ";", "set-window-option", "-t", `=${bootstrapSession}:`, "remain-on-exit", "off",
          ], options);
        });
        if (keepalive.stderr.trim()) {
          throw new Error(
            `Failed to hold detached tmux server: "${redactBoundedDiagnostic(keepalive.stderr)}"`,
          );
        }
        tmuxServerIdentity =
          (await captureTmuxServerIdentity(freshSocketPathForEvidence)) ?? undefined;
        if (!tmuxServerIdentity) {
          throw new Error("tmux_server_identity_unavailable");
        }
        freshDetachedServerIdentity = tmuxServerIdentity;
        detachedResult = await runPaneCreationCommand(
          tmuxServerIdentity,
          tmuxCommandString(detachedArgs),
          bootstrapSession,
          detachedPaneShell,
          4,
        );
      } catch (error) {
        // Reached only when bootstrap failed before new-session ran or the
        // guarded command itself threw; either way no pane will consume the file.
        discardPaneEnvFile(detachedPaneShell.envFile);
        const cleaned = await cleanupDetachedSession();
        if (!cleaned && freshDetachedServerStarted) {
          throw new TeamSessionCreationError(
            `tmux_creation_cleanup_unverified:${error instanceof Error ? error.message : String(error)}`,
            partialDetachedSession(),
            {
              provider: "tmux",
              operation: "start-server",
              rawOutput: "",
              stderr: error instanceof Error ? error.message : String(error),
              socketPath: freshSocketPathForEvidence,
              ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
            },
          );
        }
        throw error;
      }
    }
    if (detachedResult.outcome !== "executed" || detachedResult.stderr.trim()) {
      const cleaned = await cleanupDetachedSession();
      if (!cleaned) {
        throw new TeamSessionCreationError(
          "tmux_creation_cleanup_unverified",
          partialDetachedSession(),
          {
            provider: "tmux",
            operation: "new-session",
            rawOutput: detachedResult.stdout,
            stderr: detachedResult.stderr,
            ...(freshSocketPathForEvidence
              ? { socketPath: freshSocketPathForEvidence }
              : {}),
            ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
          },
        );
      }
      throw new Error(
        `Failed to create detached tmux session: "${detachedResult.stdout.trim()}"`,
      );
    }
    const detachedRecord = parseTmuxCreationRecord(
      detachedResult.stdout,
      4,
      currentStrictProcessStartIdentity,
      tmuxServerIdentity,
    );
    if (
      !detachedRecord ||
      (existingDetachedIdentity &&
        !sameTmuxServerIdentity(
          detachedRecord.identity,
          existingDetachedIdentity,
        ))
    ) {
      const cleaned = await cleanupDetachedSession();
      if (!cleaned) {
        throw new TeamSessionCreationError(
          "tmux_creation_cleanup_unverified",
          partialDetachedSession(),
          {
            provider: "tmux",
            operation: "new-session",
            rawOutput: detachedResult.stdout,
            stderr: detachedResult.stderr,
            ...(freshSocketPathForEvidence
              ? { socketPath: freshSocketPathForEvidence }
              : {}),
            ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
          },
        );
      }
      throw new Error(
        `Failed to create detached tmux session: "${detachedResult.stdout.trim()}"`,
      );
    }
    if (
      freshDetachedServerIdentity &&
      !sameTmuxServerIdentity(
        detachedRecord.identity,
        freshDetachedServerIdentity,
      )
    ) {
      const cleaned = await cleanupDetachedSession();
      if (!cleaned) {
        throw new TeamSessionCreationError(
          "tmux_creation_cleanup_unverified",
          partialDetachedSession(),
          {
            provider: "tmux",
            operation: "new-session",
            rawOutput: detachedResult.stdout,
            stderr: detachedResult.stderr,
            ...(freshSocketPathForEvidence
              ? { socketPath: freshSocketPathForEvidence }
              : {}),
            tmuxServerIdentity: freshDetachedServerIdentity,
          },
        );
      }
      throw new Error("tmux_server_identity_creation_mismatch");
    }
    tmuxServerIdentity = detachedRecord.identity;
    sessionAndWindow = detachedRecord.resource;
    leaderPaneId = detachedRecord.paneId;
    detachedCreationKnown = true;
    createdDetachedSession = true;
    if (freshDetachedServerIdentity) {
      const restored = await runGuardedNativeTmuxCommand(
        tmuxServerIdentity,
        tmuxCommandString(bootstrapSession
          ? ["kill-session", "-t", `=${bootstrapSession}`]
          : ["set-option", "-g", "exit-empty", "on"]),
        bootstrapSession ? `=${bootstrapSession}` : detachedSessionName,
      );
      if (restored.outcome !== "executed") {
        const cleaned = await cleanupDetachedSession();
        if (!cleaned) {
          throw new TeamSessionCreationError(
            "tmux_creation_cleanup_unverified",
            partialDetachedSession(),
            {
              provider: "tmux",
              operation: "new-session",
              rawOutput: detachedResult.stdout,
              stderr: detachedResult.stderr,
              ...(freshSocketPathForEvidence
                ? { socketPath: freshSocketPathForEvidence }
                : {}),
              tmuxServerIdentity: freshDetachedServerIdentity,
            },
          );
        }
        throw new Error("tmux_server_identity_restore_failed");
      }
    }
    if ((await observeTmuxServerIdentity(tmuxServerIdentity)) !== "matching") {
      const cleaned = await cleanupDetachedSession();
      if (!cleaned) {
        throw new TeamSessionCreationError(
          "tmux_creation_cleanup_unverified",
          partialDetachedSession(),
          {
            provider: "tmux",
            operation: "new-session",
            rawOutput: detachedResult.stdout,
            stderr: detachedResult.stderr,
            ...(freshSocketPathForEvidence
              ? { socketPath: freshSocketPathForEvidence }
              : {}),
            ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
          },
        );
      }
      throw new Error("tmux_server_identity_revalidation_failed");
    }
  }

  if (!herdrBackend && inTmux && envPaneId) {
    try {
      const targetedContextResult = await tmuxExecAsync(
        tmuxArgsForIdentity(tmuxServerIdentity!, [
          "display-message",
          "-p",
          "-t",
          envPaneId,
          "#S:#I",
        ]),
        { stripTmux: true, timeout: 2_000 },
      );
      sessionAndWindow = targetedContextResult.stdout.trim();
    } catch {
      sessionAndWindow = "";
      leaderPaneId = "";
    }
  }

  // Fallback when TMUX_PANE is unavailable/invalid. Herdr never enters: its
  // session target is the workspace id and an untracked leader (empty pane
  // id) is valid — dereferencing the absent tmux identity here crashed
  // herdr-only creation after the workspace was already allocated.
  if (!herdrBackend && (!sessionAndWindow || !leaderPaneId)) {
    const contextResult = await tmuxCmdAsync(
      tmuxArgsForIdentity(tmuxServerIdentity!, [
        "display-message",
        "-p",
        "#S:#I #{pane_id}",
      ]),
      { stripTmux: true, timeout: 2_000 },
    );
    const contextLine = contextResult.stdout.trim();
    const contextMatch = contextLine.match(/^(\S+)\s+(%\d+)$/);
    if (!contextMatch) {
      throw new Error(`Failed to resolve tmux context: "${contextLine}"`);
    }
    sessionAndWindow = contextMatch[1];
    leaderPaneId = contextMatch[2];
  }

  if (useDedicatedWindow) {
    const targetSession = sessionAndWindow.split(":")[0] ?? sessionAndWindow;
    const windowName = `omc-${sanitizeName(teamName)}`.slice(0, 32);
    const newWindowPaneShell = workerPaneShellCommand();
    const newWindowArgs = [
      "new-window",
      "-d",
      "-P",
      "-F",
      "#S:#I\t#{pane_id}\t#{socket_path}\t#{pid}\t#{window_id}",
      "-t",
      `=${targetSession}`,
      "-n",
      windowName,
      "-c",
      tmuxFormatEscape(cwd),
      ...newWindowPaneShell.args,
    ];
    let newWindowResult: Awaited<
      ReturnType<typeof runGuardedNativeTmuxCommand>
    >;
    try {
      newWindowResult = await runPaneCreationCommand(
        tmuxServerIdentity!,
        tmuxCommandString(newWindowArgs),
        `=${targetSession}`,
        newWindowPaneShell,
        4,
      );
    } catch (error) {
      const creationError = new TeamSessionCreationError(
        `Failed to create team tmux window: ${error instanceof Error ? error.message : String(error)}`,
        partialCreationSession(sessionAndWindow, "dedicated-window"),
        {
          provider: "tmux",
          operation: "new-window",
          rawOutput: "",
          stderr: error instanceof Error ? error.message : String(error),
          ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
        },
      );
      // Guard construction failed before tmux could execute; no allocation
      // exists, so this failure is explicitly verified rather than treated as
      // unknown cleanup.
      creationError.cleanupStatus = "verified";
      throw creationError;
    }
    const newWindowRecord =
      newWindowResult.outcome === "executed"
        ? parseTmuxCreationRecord(
            newWindowResult.stdout,
            5,
            currentStrictProcessStartIdentity,
            tmuxServerIdentity,
          )
        : null;
    if (
      !newWindowRecord ||
      !sameTmuxServerIdentity(newWindowRecord.identity, tmuxServerIdentity)
    ) {
      const creationError = new TeamSessionCreationError(
        `Failed to create team tmux window: "${newWindowResult.stdout.trim()}"`,
        partialCreationSession(sessionAndWindow, "dedicated-window"),
        {
          provider: "tmux",
          operation: "new-window",
          rawOutput: newWindowResult.stdout,
          stderr: newWindowResult.stderr,
          tmuxServerIdentity,
        },
      );
      if (newWindowResult.outcome === "not_executed") {
        // The guard explicitly selected its false branch, so no new window
        // was allocated and normal startup rollback may continue.
        creationError.cleanupStatus = "verified";
      } else {
        // An executed command with malformed output, or an unknown marker,
        // may have allocated a window whose native ID is unavailable. Never
        // enumerate/adopt by name; preserve the typed unknown evidence.
      }
      throw creationError;
    }
    sessionAndWindow = newWindowRecord.resource;
    leaderPaneId = newWindowRecord.paneId;
    sessionMode = "dedicated-window";
    createdDedicatedWindow = true;
    createdDedicatedWindowId = newWindowRecord.windowId;
  }

  const teamTarget = sessionAndWindow; // "session:window" or "cmux:workspace" form
  const resolvedSessionName = teamTarget.split(":")[0];

  if (!inCmux && !herdrBackend && tmuxServerIdentity) {
    try {
      await configureTmuxClipboardAtIdentity(
        tmuxServerIdentity,
        `=${resolvedSessionName}:`,
      );
    } catch {
      // Clipboard setup is optional; the final identity revalidation below
      // remains authoritative for publication.
    }
  }

  const partialSession = (): TeamSession => ({
    sessionName: teamTarget,
    leaderPaneId,
    workerPaneIds: [...workerPaneIds],
    sessionMode,
    ...(tmuxServerIdentity
      ? { tmuxServerIdentity: { ...tmuxServerIdentity } }
      : {}),
  });
  const cleanupCreatedResources = async (): Promise<boolean> => {
    if (!tmuxServerIdentity && !inCmux && !herdrBackend) return false;
    if (untrackedProviderAllocation) {
      // An unknown pane response in a pre-existing shared window cannot be
      // repaired by deleting the previously-known panes: the new pane may
      // still exist. Only death of the original server proves it absent.
      // Detached sessions and dedicated windows are whole containers created
      // by this call, so disposing that complete container is safe.
      const originalServerObservation = tmuxServerIdentity
        ? await observeTmuxServerIdentity(tmuxServerIdentity)
        : "unknown";
      if (
        !createdDetachedSession &&
        !createdDedicatedWindow &&
        originalServerObservation !== "dead"
      ) {
        return false;
      }
    }
    // A Herdr team workspace is always created by this call. When the first
    // worker tab failed before any pane id was recorded there are no panes for
    // killTeamSession to prove, so close the empty workspace directly.
    if (herdrBackend && workerPaneIds.length === 0) {
      try {
        await herdrCloseWorkspace(herdrWorkspaceIdFromSessionTarget(teamTarget));
        return true;
      } catch {
        return false;
      }
    }
    const ownsProviderResource =
      createdDetachedSession ||
      createdDedicatedWindow ||
      workerPaneIds.length > 0;
    if (!ownsProviderResource) return true;
    const cleanupTarget =
      sessionMode === "detached-session" ? resolvedSessionName : teamTarget;
    try {
      return await killTeamSession(cleanupTarget, workerPaneIds, leaderPaneId, {
        sessionMode,
        ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
        windowCreatedByCaller: createdDedicatedWindow,
        createdWindowId: createdDedicatedWindowId,
      });
    } catch {
      return false;
    }
  };

  if (workerCount <= 0) {
    // Herdr-only creation has no tmux server identity by design: the team
    // workspace is the provider resource. The tmux-only initialization below
    // (mouse option, leader select-pane) would throw
    // tmux_server_identity_unavailable AFTER the workspace was allocated,
    // leaking it. Herdr needs none of it — the workspace allocation is the
    // whole zero-worker creation.
    if (!inCmux && !herdrBackend) {
      if (!tmuxServerIdentity)
        throw new Error("tmux_server_identity_unavailable");
      try {
        const result = await runGuardedNativeTmuxCommand(
          tmuxServerIdentity,
          tmuxCommandString([
            "set-option",
            "-t",
            `=${resolvedSessionName}:`,
            "mouse",
            "on",
          ]),
          `=${resolvedSessionName}:`,
        );
        if (result.outcome !== "executed")
          throw new Error("tmux_server_guard_failed");
      } catch {
        // UI preferences are best-effort; identity validation below still
        // prevents publication after an incarnation change.
      }
      if (sessionMode !== "dedicated-window") {
        try {
          const result = await runGuardedNativeTmuxCommand(
            tmuxServerIdentity,
            tmuxCommandString(["select-pane", "-t", leaderPaneId]),
            leaderPaneId,
          );
          if (result.outcome !== "executed")
            throw new Error("tmux_server_guard_failed");
        } catch {
          // Selecting the leader is also optional and must not hide the
          // authoritative post-create identity check.
        }
      }
    }
    if (
      tmuxServerIdentity &&
      (await observeTmuxServerIdentity(tmuxServerIdentity)) !== "matching"
    ) {
      const cleaned = await cleanupCreatedResources();
      if (!cleaned) {
        throw new TeamSessionCreationError(
          "tmux_server_identity_revalidation_failed:cleanup_unverified",
          partialSession(),
        );
      }
      throw new Error("tmux_server_identity_revalidation_failed");
    }
    return {
      sessionName: teamTarget,
      leaderPaneId,
      workerPaneIds,
      sessionMode,
      ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
    };
  }

  // Create worker panes: first via horizontal split off leader, rest stacked vertically on right.
  // Every post-create required step remains inside this rollback boundary so a
  // failed layout/association cannot strand panes without ownership evidence.
  try {
    for (let i = 0; i < workerCount; i++) {
      const splitTarget = i === 0 ? leaderPaneId : workerPaneIds[i - 1];
      if (herdrBackend) {
        const workspaceId = herdrWorkspaceIdFromSessionTarget(
          teamTarget || sessionAndWindow,
        );
        const tab = await herdrCreateWorkerTab(
          workspaceId,
          cwd,
          `worker-${i + 1}`,
        );
        workerPaneIds.push(tab.paneId);
        continue;
      }
      if (inCmux) {
        const direction = i === 0 ? "right" : "down";
        const split = await cmuxSplitSurface(splitTarget, direction, cwd);
        if (!split.paneId) {
          const creationError = new TeamSessionCreationError(
            `Failed to resolve cmux surface id: ${JSON.stringify(split.stdout.trim())}`,
            partialSession(),
            {
              provider: "cmux",
              operation: "new-split",
              rawOutput: split.stdout,
              stderr: split.stderr,
            },
          );
          untrackedProviderAllocation = true;
          throw creationError;
        }
        workerPaneIds.push(split.paneId);
        continue;
      }

      const splitType = i === 0 ? "-h" : "-v";
      const splitPaneShell = workerPaneShellCommand();
      const splitArgs = [
        "split-window",
        splitType,
        "-t",
        splitTarget,
        "-d",
        "-P",
        "-F",
        "#{pane_id}\t#{socket_path}\t#{pid}",
        "-c",
        tmuxFormatEscape(cwd),
        ...splitPaneShell.args,
      ];
      const splitResult = await runPaneCreationCommand(
        tmuxServerIdentity!,
        tmuxCommandString(splitArgs),
        splitTarget,
        splitPaneShell,
        3,
      );
      if (splitResult.outcome !== "executed") {
        const creationError = new TeamSessionCreationError(
          `tmux_server_guard_${splitResult.outcome}`,
          partialSession(),
          {
            provider: "tmux",
            operation: "split-window",
            rawOutput: splitResult.stdout,
            stderr: splitResult.stderr,
            tmuxServerIdentity,
          },
        );
        if (splitResult.outcome === "not_executed") {
          // The explicit false branch proves that the native command was not
          // entered; previously-known panes may still be cleaned normally.
          creationError.cleanupStatus = "verified";
        } else {
          // A missing/timeout marker leaves the native allocation untracked.
          // Shared-window cleanup must not claim success from old pane IDs.
          untrackedProviderAllocation = true;
        }
        throw creationError;
      }
      const splitRecord = parseTmuxCreationRecord(
        splitResult.stdout,
        3,
        currentStrictProcessStartIdentity,
        tmuxServerIdentity,
      );
      if (
        !splitRecord ||
        !sameTmuxServerIdentity(splitRecord.identity, tmuxServerIdentity)
      ) {
        const creationError = new TeamSessionCreationError(
          `Failed to create team tmux pane: "${splitResult.stdout.trim()}"`,
          partialSession(),
          {
            provider: "tmux",
            operation: "split-window",
            rawOutput: splitResult.stdout,
            stderr: splitResult.stderr,
            tmuxServerIdentity,
          },
        );
        untrackedProviderAllocation = true;
        throw creationError;
      }
      workerPaneIds.push(splitRecord.paneId);
    }

    if (!inCmux && !herdrBackend) {
      await applyMainVerticalLayout(teamTarget, {
        required: true,
        tmuxServerIdentity,
      });

      try {
        const result = await runGuardedNativeTmuxCommand(
          tmuxServerIdentity!,
          tmuxCommandString([
            "set-option",
            "-t",
            `=${resolvedSessionName}:`,
            "mouse",
            "on",
          ]),
          `=${resolvedSessionName}:`,
        );
        if (result.outcome !== "executed")
          throw new Error("tmux_server_guard_failed");
      } catch {
        // Optional UI preference; do not publish without the final identity
        // check below.
      }

      if (sessionMode !== "dedicated-window") {
        try {
          const result = await runGuardedNativeTmuxCommand(
            tmuxServerIdentity!,
            tmuxCommandString(["select-pane", "-t", leaderPaneId]),
            leaderPaneId,
          );
          if (result.outcome !== "executed")
            throw new Error("tmux_server_guard_failed");
        } catch {
          // Optional focus selection; creation identity remains authoritative.
        }
      }
    }
  } catch (error) {
    const cleaned = await cleanupCreatedResources();
    if (!cleaned) {
      throw new TeamSessionCreationError(
        `tmux_creation_cleanup_unverified:${error instanceof Error ? error.message : String(error)}`,
        partialSession(),
        error instanceof TeamSessionCreationError
          ? error.creationEvidence
          : undefined,
      );
    }
    if (error instanceof TeamSessionCreationError)
      error.cleanupStatus = "verified";
    throw error;
  }
  try {
    await Promise.all(
      workerPaneIds.map((workerPaneId) =>
        waitForShellReady(workerPaneId, {
          timeoutMs: 5_000,
          tmuxServerIdentity,
        }),
      ),
    );

    if (
      tmuxServerIdentity &&
      (await observeTmuxServerIdentity(tmuxServerIdentity)) !== "matching"
    ) {
      throw new Error("tmux_server_identity_revalidation_failed");
    }
  } catch (error) {
    const cleaned = await cleanupCreatedResources();
    if (!cleaned) {
      throw new TeamSessionCreationError(
        `tmux_creation_cleanup_unverified:${error instanceof Error ? error.message : String(error)}`,
        partialSession(),
        error instanceof TeamSessionCreationError
          ? error.creationEvidence
          : undefined,
      );
    }
    if (error instanceof TeamSessionCreationError)
      error.cleanupStatus = "verified";
    throw error;
  }
  return {
    sessionName: teamTarget,
    leaderPaneId,
    workerPaneIds,
    sessionMode,
    ...(tmuxServerIdentity ? { tmuxServerIdentity } : {}),
  };
}

/**
 * Spawn a CLI agent in a specific pane.

 * Worker startup: env OMC_TEAM_WORKER={teamName}/workerName shell -lc "exec agentCmd"
 */
export async function spawnWorkerInPane(
  sessionName: string,
  paneId: string,
  config: WorkerPaneConfig,
): Promise<void> {
  validateTeamName(config.teamName);
  const ownedTmuxIdentity = config.tmuxServerIdentity;
  if (
    !isCmuxSurfaceTarget(paneId) &&
    !isHerdrPaneId(paneId) &&
    !ownedTmuxIdentity
  ) {
    throw new Error("worker_start_tmux_server_identity_missing");
  }
  if (ownedTmuxIdentity) {
    if (
      !isValidTmuxServerIdentity(ownedTmuxIdentity) ||
      (await observeTmuxServerIdentity(ownedTmuxIdentity)) !== "matching"
    ) {
      throw new Error("worker_start_tmux_server_identity_unverified");
    }
  }
  if (config.launchAttempt && config.launchAttempt.pane_id !== paneId) {
    throw new Error("worker_launch_attempt_pane_mismatch");
  }
  let startCmd = "";
  let fingerprint = config.launchAttempt?.attempt_id.slice(0, 12) ?? "unbuilt";
  let materializedTransport:
    | Awaited<ReturnType<typeof materializeWorkerLaunchTransport>>
    | undefined;
  const nativeAttemptTransport =
    process.platform === "win32" &&
    !isUnixLikeOnWindows() &&
    Boolean(config.launchAttempt) &&
    !isCmuxSurfaceTarget(paneId);
  const supervisedLaunch = Boolean(config.launchAttempt);
  const requireAcknowledgement = async (): Promise<void> => {
    if (!config.launchAttempt) return;
    const accepted = await awaitWorkerLaunchAcknowledgement(
      config.launchAttempt,
    );
    if (!accepted.ok) {
      throw new Error(
        `worker_start_ack_${accepted.reason}:${config.workerName}:${paneId}:${config.launchAttempt.attempt_id.slice(0, 12)}`,
      );
    }
    if (!(await awaitWorkerLaunchProviderStarted(config.launchAttempt))) {
      const attestationFailure = await readWorkerLaunchBinaryAttestationFailure(config.launchAttempt);
      if (attestationFailure) throw new Error(attestationFailure);
      // A provider that exits at once (grok when not signed in) never reports started; its pane still
      // shows why, until the spawn cleanup removes it. Only a fixed code is added, never the pane text.
      const providerError = await readProviderExitError(
        config.launchAttempt.provider,
        config.launchAttempt.attempt_id,
        () =>
          captureTeamPane(paneId, {
            joinWrappedLines: true,
            ...(ownedTmuxIdentity ? { tmuxServerIdentity: ownedTmuxIdentity } : {}),
          }),
      );
      throw new Error(
        `worker_start_provider_failed:${config.workerName}:${paneId}:${config.launchAttempt.attempt_id.slice(0, 12)}` +
          (providerError ? ` provider_error=${providerError}` : ""),
      );
    }
  };

  try {
    if (supervisedLaunch && config.launchAttempt) {
      // Every supervised launch (Windows native, cmux surface, or POSIX tmux)
      // materializes the attempt-owned transport: owner + bootstrap descriptor
      // + wrapper. Native Windows then delivers the wrapper command; POSIX and
      // cmux deliver the runtime CLI invocation pointing at the descriptor.
      materializedTransport = await materializeWorkerLaunchTransport({
        attempt: config.launchAttempt,
        providerArgv: getLaunchWords(config),
        cwd: config.cwd,
        providerEnv: config.envVars,
        releaseAfterSpawn: Boolean(config.envVars.OMC_RECOVERY_GATE_SPEC),
        ...(config.binaryAttestation
          ? { binaryAttestation: config.binaryAttestation }
          : {}),
        windowsDelivery: nativeAttemptTransport,
      });
      startCmd = nativeAttemptTransport
        ? materializedTransport.wrapperRelativePath
        : buildWorkerStartCommand(config, materializedTransport.authorityDigest);
    } else {
      startCmd = buildWorkerStartCommand(config);
    }
    const transportKind = nativeAttemptTransport
      ? "attempt_wrapper"
      : supervisedLaunch
        ? "attempt_descriptor"
        : "inline";
    fingerprint = commandFingerprint(startCmd);
    const commandBytes = Buffer.byteLength(startCmd, "utf8");
    logWorkerSpawnDiagnostic(
      `worker start delivery begin session=${sessionName} pane=${paneId} ` +
        `worker=${config.workerName} cmdSha=${fingerprint} cmdBytes=${commandBytes} ` +
        `transport=${transportKind}`,
    );

    if (isHerdrPaneId(paneId)) {
      // pane run queues command text + Enter as one submission; the shell in
      // the fresh tab then execs the worker start command and Herdr's agent
      // detection recognizes the worker CLI without any typing state machine.
      await herdrRunPaneCommand(paneId, startCmd);
      await requireAcknowledgement();
      logWorkerSpawnDiagnostic(
        `worker start delivery accepted session=${sessionName} pane=${paneId} ` +
          `worker=${config.workerName} cmdSha=${fingerprint} transport=herdr_pane_run`,
      );
      return;
    }

    if (isCmuxSurfaceTarget(paneId)) {
      await cmuxSendSurface(paneId, startCmd);
      await cmuxSendSurfaceKey(paneId, "Enter");
      await requireAcknowledgement();
      logWorkerSpawnDiagnostic(
        `worker start delivery accepted session=${sessionName} pane=${paneId} ` +
          `worker=${config.workerName} cmdSha=${fingerprint}`,
      );
      return;
    }

    const shellReady = await waitForShellReady(paneId, {
      tmuxServerIdentity: ownedTmuxIdentity,
    });
    if (!shellReady) {
      throw new Error(
        `worker_start_shell_not_ready:${config.workerName}:${paneId}:${fingerprint}`,
      );
    }

    const sendArgs = ["send-keys", "-t", paneId, "-l", startCmd];
    const sendResult = await (async () => {
      const result = await runGuardedNativeTmuxCommand(
        ownedTmuxIdentity!,
        tmuxCommandString(sendArgs),
        paneId,
      );
      if (result.outcome !== "executed")
        throw new Error("worker_start_tmux_server_guard_failed");
      return result;
    })();
    logWorkerSpawnDiagnostic(
      `worker start send-keys literal session=${sessionName} pane=${paneId} ` +
        `worker=${config.workerName} cmdSha=${fingerprint} cmdBytes=${commandBytes} ` +
        `sendStatus=0 stderr=${JSON.stringify(redactBoundedDiagnostic(sendResult.stderr))}`,
    );

    if (!config.launchAttempt) {
      const delivered = await verifyWorkerStartCommandDelivered(
        paneId,
        startCmd,
        ownedTmuxIdentity,
      );
      if (!delivered) {
        throw new Error(
          `worker_start_delivery_unverified:${config.workerName}:${paneId}:${fingerprint}`,
        );
      }
    }

    const enterArgs = ["send-keys", "-t", paneId, "Enter"];
    const enterResult = await (async () => {
      const result = await runGuardedNativeTmuxCommand(
        ownedTmuxIdentity!,
        tmuxCommandString(enterArgs),
        paneId,
      );
      if (result.outcome !== "executed")
        throw new Error("worker_start_tmux_server_guard_failed");
      return result;
    })();
    logWorkerSpawnDiagnostic(
      `worker start submit key sent session=${sessionName} pane=${paneId} ` +
        `worker=${config.workerName} cmdSha=${fingerprint} cmdBytes=${commandBytes} ` +
        `sendStatus=0 stderr=${JSON.stringify(redactBoundedDiagnostic(enterResult.stderr))}`,
    );
    if (nativeAttemptTransport) {
      const [status, observation] = await Promise.all([
        getPaneCurrentCommandStatus(paneId, ownedTmuxIdentity),
        capturePaneObservation(paneId, {
          operation: "worker-start-post-enter",
          ...(ownedTmuxIdentity
            ? { tmuxServerIdentity: ownedTmuxIdentity }
            : {}),
        }),
      ]);
      const captured = observation.ok ? observation.captured : "";
      const captureSha = captured ? commandFingerprint(captured) : "none";
      logWorkerSpawnDiagnostic(
        `worker start post-enter observation session=${sessionName} pane=${paneId} ` +
          `worker=${config.workerName} cmdSha=${fingerprint} paneStatus=${JSON.stringify(
            status
              ? `${status.dead ? "1" : "0"} ${redactBoundedDiagnostic(status.command, 96)}`
              : "unavailable",
          )} ` +
          `captureOk=${observation.ok} captureBytes=${Buffer.byteLength(captured, "utf8")} captureSha=${captureSha}`,
      );
    }

    if (config.launchAttempt) {
      await requireAcknowledgement();
    } else {
      const submitted = await verifyWorkerStartCommandSubmitted(
        paneId,
        startCmd,
        {
          tmuxServerIdentity: ownedTmuxIdentity,
        },
      );
      if (!submitted) {
        throw new Error(
          `worker_start_submit_unverified:${config.workerName}:${paneId}:${fingerprint}`,
        );
      }
    }
  } catch (error) {
    if (config.launchAttempt) {
      await revokeWorkerLaunchAttempt(
        config.launchAttempt,
        "launch_failed",
      ).catch(() => undefined);
    }
    if (
      config.launchAttempt &&
      (!materializedTransport ||
        existsSync(materializedTransport.bootstrapDescriptorPath))
    ) {
      const cleaned = await cleanupWorkerLaunchTransport(
        config.launchAttempt,
        "launch_failed",
      ).catch(() => false);
      if (!cleaned) {
        logWorkerSpawnDiagnostic(
          `worker start transport cleanup unverified session=${sessionName} pane=${paneId} ` +
            `worker=${config.workerName} cmdSha=${fingerprint}`,
        );
      }
    }
    logWorkerSpawnDiagnostic(
      `worker start failed session=${sessionName} pane=${paneId} worker=${config.workerName} ` +
        `cmdSha=${fingerprint} error=${JSON.stringify(redactBoundedDiagnostic(error))}`,
    );
    throw error;
  }
}

export async function spawnOwnedWorkerInPane(
  sessionName: string,
  ownership: WorkerPaneOwnership,
  config: WorkerPaneConfig,
): Promise<StartupPaneContext> {
  if (
    ownership.provider === "tmux" &&
    !isValidTmuxServerIdentity(ownership.tmuxServerIdentity)
  ) {
    throw new Error("worker_launch_tmux_server_identity_missing");
  }
  if (!config.provider) throw new Error("worker_launch_provider_missing");
  if (!config.launchBootstrapPath)
    throw new Error("worker_launch_bootstrap_path_missing");
  if (!config.launchStateCwd)
    throw new Error("worker_launch_state_cwd_missing");
  const instanceId = config.instanceId;
  if (!isValidTeamInstanceId(instanceId))
    throw new Error("worker_launch_instance_id_invalid");
  const attempt = await prepareWorkerLaunchAttempt({
    cwd: config.launchStateCwd,
    teamName: config.teamName,
    workerName: config.workerName,
    instanceId,
    paneId: ownership.paneId,
    provider: config.provider,
    runtimeCliPath: config.launchBootstrapPath,
    ...(config.launchContext ? { context: config.launchContext } : {}),
  });
  try {
    const launchEnv: Record<string, string> = {
      ...config.envVars,
      OMC_WORKER_LAUNCH_ATTEMPT_ID: attempt.attempt_id,
    };
    if (launchEnv.OMC_RECOVERY_GATE_SPEC) {
      const gate = JSON.parse(launchEnv.OMC_RECOVERY_GATE_SPEC) as Record<
        string,
        unknown
      >;
      launchEnv.OMC_RECOVERY_GATE_SPEC = JSON.stringify({
        ...gate,
        launchAttempt: attempt,
      });
    }
    await spawnWorkerInPane(sessionName, ownership.paneId, {
      ...config,
      envVars: launchEnv,
      launchAttempt: attempt,
      ...(ownership.provider === "tmux" && ownership.tmuxServerIdentity
        ? { tmuxServerIdentity: ownership.tmuxServerIdentity }
        : {}),
    });
    return { ownership, attempt, provider: config.provider };
  } catch (error) {
    // The pane's process tree is read right before the provider is terminated (the last argument), and signalled first in the cleanup: a
    // descendant that left the provider's process group is no longer below the pane's root once the provider is gone, and the kill of the
    // pane reads the tree after that (OMC_TEAM_KILL_PANE_TREE). Not read of a pane that the kill of the pane refuses (the pane of the leader,
    // a reserved one, one that no longer shows to be a pane of the team).
    let fencedTrees: PaneProcessTree[] = [];
    const cleaned = await retireAndCleanupCurrentWorkerLaunchAttempt(
      attempt,
      "launch_failed",
      async () => {
        const results: PaneTreeTermination[] = [];
        try {
          for (const tree of fencedTrees)
            results.push(await terminatePaneProcessTree(tree));
          const killed = await killOwnedWorkerPane(ownership);
          if (killed) results.push(killed);
          return (await getOwnedWorkerLiveness(ownership)) === "dead";
        } catch {
          return false;
        } finally {
          warnPaneTreeSurvivors(config.workerName, results);
        }
      },
      async (persisted) => {
        const read = await readFencedPaneTree(
          ownership,
          { verifyTeamTargetOwnership, capturePaneProcessTree },
          persisted,
        );
        fencedTrees = read.trees;
        return read.record;
      },
    ).catch(() => false);
    if (!cleaned)
      throw new Error(
        `worker_launch_cleanup_unverified:${config.workerName}:${ownership.paneId}`,
      );
    throw error;
  }
}

function normalizeTmuxCapture(value: string): string {
  return value.replace(/\r/g, "").replace(/\s+/g, " ").trim();
}

function normalizeTmuxCaptureForDelivery(value: string): string {
  return value.replace(/\r/g, "").replace(/\s+/g, "");
}

export type PaneCaptureObservation =
  | { ok: true; captured: string }
  | { ok: false; error: string };

function safePaneDiagnosticToken(paneId: string): string {
  return paneId.replace(/[^A-Za-z0-9%._:-]/g, "?").slice(0, 128);
}

async function capturePaneObservation(
  paneId: string,
  opts: {
    joinWrappedLines?: boolean;
    operation?: string;
    tmuxServerIdentity?: TmuxServerIdentity;
    serverIdentityDependencies?: TmuxServerIdentityDependencies;
  } = {},
): Promise<PaneCaptureObservation> {
  try {
    if (isCmuxSurfaceTarget(paneId)) {
      return { ok: true, captured: await cmuxCaptureSurface(paneId) };
    }
    if (isHerdrPaneId(paneId)) {
      try {
        return { ok: true, captured: await captureHerdrWorkerPane(paneId) };
      } catch (error) {
        return {
          ok: false,
          error: `herdr_capture_failed:${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    if (opts.tmuxServerIdentity) {
      if (
        !isValidTmuxServerIdentity(opts.tmuxServerIdentity) ||
        (await observeTmuxServerIdentity(
          opts.tmuxServerIdentity,
          opts.serverIdentityDependencies,
        )) !== "matching"
      ) {
        return { ok: false, error: "tmux_server_identity_unverified" };
      }
    }
    const args = opts.joinWrappedLines
      ? ["capture-pane", "-J", "-t", paneId, "-p", "-S", "-80"]
      : ["capture-pane", "-t", paneId, "-p", "-S", "-80"];
    const result = opts.tmuxServerIdentity
      ? await tmuxExecAsync(
          tmuxArgsForIdentity(opts.tmuxServerIdentity, args),
          { timeout: 2_000, stripTmux: true },
        )
      : await tmuxExecAsync(args);
    if (
      opts.tmuxServerIdentity &&
      (await observeTmuxServerIdentity(
        opts.tmuxServerIdentity,
        opts.serverIdentityDependencies,
      )) !== "matching"
    ) {
      return { ok: false, error: "tmux_server_identity_changed" };
    }
    return { ok: true, captured: result.stdout };
  } catch (error) {
    const operation = (opts.operation ?? "capture")
      .replace(/[^A-Za-z0-9._-]/g, "?")
      .slice(0, 64);
    const message = redactBoundedDiagnostic(error);
    logWorkerSpawnDiagnostic(
      `pane capture failed operation=${operation} pane=${safePaneDiagnosticToken(paneId)} error=${JSON.stringify(message)}`,
    );
    return { ok: false, error: message };
  }
}

async function capturePaneAsync(
  paneId: string,
  opts: {
    joinWrappedLines?: boolean;
    operation?: string;
    tmuxServerIdentity?: TmuxServerIdentity;
  } = {},
): Promise<string> {
  const observation = await capturePaneObservation(paneId, opts);
  return observation.ok ? observation.captured : "";
}

export async function captureTeamPane(
  paneId: string,
  options: {
    joinWrappedLines?: boolean;
    tmuxServerIdentity?: TmuxServerIdentity;
  } = {},
): Promise<string> {
  return capturePaneAsync(paneId, options);
}

/** Capture an owned pane only while the original tmux incarnation matches. */
export async function captureOwnedTeamPane(
  ownership: WorkerPaneOwnership,
  options: { joinWrappedLines?: boolean } = {},
): Promise<string> {
  return (await readOwnedTeamPane(ownership, options)) ?? "";
}

/**
 * The text of an owned pane, or null when it cannot be read: its ownership is not proven for the original tmux incarnation,
 * or the capture failed. An empty pane reads as "".
 */
export async function readOwnedTeamPane(
  ownership: WorkerPaneOwnership,
  options: { joinWrappedLines?: boolean } = {},
): Promise<string | null> {
  if (ownership.provider === "cmux")
    return isCmuxSurfaceTarget(ownership.paneId)
      ? readTeamPane(ownership.paneId, options)
      : null;
  // herdr ownership carries no tmux server identity and captures by pane id, as getOwnedWorkerLiveness
  // reads it. A pane id that is not a herdr id would reach the unguarded tmux capture of another pane.
  if (ownership.provider === "herdr")
    return isHerdrPaneId(ownership.paneId)
      ? readTeamPane(ownership.paneId, options)
      : null;
  if (
    !isValidTmuxServerIdentity(ownership.tmuxServerIdentity) ||
    !TMUX_MAILBOX_PANE_ID.test(ownership.paneId)
  )
    return null;
  return readTeamPane(ownership.paneId, {
    ...options,
    tmuxServerIdentity: ownership.tmuxServerIdentity,
  });
}

async function readTeamPane(
  paneId: string,
  options: { joinWrappedLines?: boolean; tmuxServerIdentity?: TmuxServerIdentity } = {},
): Promise<string | null> {
  const observation = await capturePaneObservation(paneId, options);
  return observation.ok ? observation.captured : null;
}

export async function sendTeamPaneKey(
  paneId: string,
  key: string,
  tmuxServerIdentity?: TmuxServerIdentity,
): Promise<void> {
  if (isCorePane(paneId)) {
    const coreKey = new Map<string, string>([
      ["Enter", "enter"],
      ["Return", "enter"],
      ["C-m", "enter"],
      ["enter", "enter"],
      ["Escape", "esc"],
      ["Esc", "esc"],
      ["esc", "esc"],
      ["C-c", "ctrl+c"],
      ["Down", "down"],
      ["down", "down"],
      ["Up", "up"],
      ["up", "up"],
      ["Left", "left"],
      ["left", "left"],
      ["Right", "right"],
      ["right", "right"],
      ["Tab", "tab"],
      ["tab", "tab"],
    ]).get(key);
    if (!coreKey) throw new Error("core_unsupported_send_key");
    await coreCommand(paneId, "keys", [coreKey], {});
    return;
  }
  if (isHerdrPaneId(paneId)) {
    // Herdr accepts only its logical keys; tmux key names are translated and
    // any other name is refused rather than forwarded as an unknown key.
    const herdrKey = new Map<string, "enter" | "esc" | "ctrl+c">([
      ["Enter", "enter"],
      ["Return", "enter"],
      ["C-m", "enter"],
      ["enter", "enter"],
      ["Escape", "esc"],
      ["Esc", "esc"],
      ["esc", "esc"],
      ["C-c", "ctrl+c"],
    ]).get(key);
    if (!herdrKey) throw new Error("herdr_unsupported_send_key");
    await herdrSendKey(paneId, herdrKey);
    return;
  }
  if (isCmuxSurfaceTarget(paneId)) {
    await cmuxSendSurfaceKey(paneId, key);
    return;
  }
  if (!tmuxServerIdentity) throw new Error("tmux_server_identity_missing");
  if (
    !isValidTmuxServerIdentity(tmuxServerIdentity) ||
    (await observeTmuxServerIdentity(tmuxServerIdentity)) !== "matching"
  ) {
    throw new Error("tmux_server_identity_unverified");
  }
  const result = await runGuardedNativeTmuxCommand(
    tmuxServerIdentity,
    tmuxCommandString(["send-keys", "-t", paneId, key]),
    paneId,
  );
  if (result.outcome !== "executed")
    throw new Error("tmux_server_guard_failed");
}

// Timings of guarded input. A pane read is one tmux call with a 2 s timeout.
const INPUT_RENDER_POLL_MS = 100;
const INPUT_RENDER_WAIT_MS = 1_000;
const INPUT_SUBMIT_POLL_MS = 150;
const INPUT_SUBMIT_WAIT_MS = 1_500;
const INPUT_SUBMIT_ATTEMPTS = 2;
const PANE_LOCK_WAIT_MS = 5_000;
const PANE_LOCK_SHORT_WAIT_MS = 1_000;
const PASTED_TEXT_MARKER = "[Pasted text";
/** A leader send that finds a draft runs again this many times, each after the pane lock is released. */
const DRAFT_RETRY_LIMIT = 4;
const DRAFT_RETRY_WAIT_MS = 1_000;
/** A leader message that has waited this long gets one notice, once per wait. */
const LEADER_ALERT_AFTER_MS = 600_000;

/** SHA-256 of the text with all whitespace removed: the form in which a pane input field is compared. */
function paneInputHash(text: string): string {
  return createHash("sha256")
    .update(text.replace(/\s+/gu, ""))
    .digest("hex");
}

/** The agent's input field on the visible screen. A failed read, or one with stderr, is `unknown`. */
async function readInputField(
  paneId: string,
  identity: TmuxServerIdentity,
): Promise<PaneInputField> {
  try {
    // tmuxCmdAsync keeps reads out of the tmuxExecAsync calls that tests count.
    const result = await tmuxCmdAsync(
      tmuxArgsForIdentity(identity, ["capture-pane", "-e", "-p", "-t", paneId]),
      { timeout: 2_000, stripTmux: true },
    );
    if (result.stderr.trim()) return { kind: "unknown" };
    return readPaneInputField(result.stdout);
  } catch {
    return { kind: "unknown" };
  }
}

/** Records the hash of the text OMC typed and has not seen leave the field. `undefined` clears it. */
function setTypedHash(
  identity: TmuxServerIdentity,
  paneId: string,
  typedSha256: string | undefined,
): void {
  const previous = readPaneInputRecord(identity, paneId);
  if (previous?.typed_sha256 === typedSha256) return;
  const next: PaneInputRecord = { schema_version: 1, server_pid: identity.server_pid };
  if (previous?.wait) next.wait = previous.wait;
  if (typedSha256 !== undefined) next.typed_sha256 = typedSha256;
  writePaneInputRecord(identity, paneId, next);
}

/**
 * Whether the leader draft guard is on. It holds a leader message only while mail retry sends it later;
 * OMC_TEAM_LEADER_DRAFT_GUARD=0 turns it off.
 */
function leaderDraftGuardEnabled(): boolean {
  return mailRetryEnabled() && process.env.OMC_TEAM_LEADER_DRAFT_GUARD !== "0";
}

/** The hash of the field when it is styled and holds `typed` with more text added by a person. */
function humanAdditionHash(field: PaneInputField, typed: string): string | undefined {
  if (field.kind !== "text" || !field.styled) return undefined;
  if (!inputFieldHolds(field, typed) || inputFieldIsExactly(field, typed)) return undefined;
  return paneInputHash(field.text);
}

/**
 * The hash of the field when it is styled text that is neither `text` nor the text OMC typed last: someone's
 * unsent draft. A placeholder reads as empty, so it is not one.
 */
function draftHash(
  field: PaneInputField,
  text: string,
  typedSha256: string | undefined,
): string | undefined {
  if (field.kind !== "text" || !field.styled || inputFieldIsExactly(field, text)) return undefined;
  const hash = paneInputHash(field.text);
  return hash === typedSha256 ? undefined : hash;
}

/** Replaces the `wait` of the pane record and keeps its typed hash. Neither left: the record is removed. */
function setPaneWait(
  identity: TmuxServerIdentity,
  paneId: string,
  wait: PaneInputRecord["wait"],
): void {
  const previous = readPaneInputRecord(identity, paneId);
  if (previous?.wait === undefined && wait === undefined) return;
  const next: PaneInputRecord = { schema_version: 1, server_pid: identity.server_pid };
  if (previous?.typed_sha256 !== undefined) next.typed_sha256 = previous.typed_sha256;
  if (wait !== undefined) next.wait = wait;
  writePaneInputRecord(identity, paneId, next);
}

/**
 * Records under the pane input lock why a leader message waits. The same reason and draft keep the start of the wait
 * and its notice; anything else starts a new wait. Returns the reason when the wait is old enough for its one notice,
 * which the caller sends after the lock is released.
 */
function setLeaderWait(
  identity: TmuxServerIdentity,
  paneId: string,
  reason: LeaderBlockReason,
  draftSha256: string | undefined,
): LeaderBlockReason | undefined {
  const previous = readPaneInputRecord(identity, paneId)?.wait;
  const kept =
    previous?.reason === reason && previous.draft_sha256 === draftSha256 ? previous : undefined;
  const nowIso = new Date().toISOString();
  const wait: NonNullable<PaneInputRecord["wait"]> = {
    reason,
    since: kept?.since ?? nowIso,
  };
  if (draftSha256 !== undefined) wait.draft_sha256 = draftSha256;
  if (kept?.alerted_at !== undefined) wait.alerted_at = kept.alerted_at;
  if (kept?.stash_tried_at !== undefined) wait.stash_tried_at = kept.stash_tried_at;
  const notify =
    wait.alerted_at === undefined && Date.now() - Date.parse(wait.since) >= LEADER_ALERT_AFTER_MS;
  if (notify) wait.alerted_at = nowIso;
  setPaneWait(identity, paneId, wait);
  return notify ? reason : undefined;
}

/** The wait a refused or held leader send leaves in the record. Other outcomes leave the record as it is. */
function recordLeaderWait(
  identity: TmuxServerIdentity,
  paneId: string,
  result: GuardedInputResult,
): LeaderBlockReason | undefined {
  if (result.kind === "not_attempted" && result.reason === "pane_in_copy_mode")
    return setLeaderWait(identity, paneId, "pane_in_copy_mode", undefined);
  if (result.kind === "not_attempted" && result.reason === "leader_draft_pending" && result.draftSha256 !== undefined)
    return setLeaderWait(identity, paneId, "leader_draft_pending", result.draftSha256);
  if (result.kind === "held" && result.draftSha256 !== undefined)
    return setLeaderWait(identity, paneId, "leader_draft_pending", result.draftSha256);
  return undefined;
}

/**
 * Whether `typed` is still waiting in the field after Enter: our text is in it, a paste placeholder is,
 * or it is unchanged from `before`. Enter has not taken it yet.
 */
function inputTextWaits(
  field: PaneInputField,
  before: PaneInputField,
  typed: string,
): boolean {
  if (field.kind !== "text") return false;
  return (
    inputFieldHolds(field, typed) ||
    field.text.includes(PASTED_TEXT_MARKER) ||
    (before.kind === "text" && inputFieldIsExactly(field, before.text))
  );
}

/**
 * Whether the pane shows that an earlier Enter sent `typed`: the provider is working on a turn, or the text is in the history
 * above the field. `unknown` when the pane cannot be read, so nothing is known.
 */
async function submittedEvidence(
  paneId: string,
  identity: TmuxServerIdentity,
  serverIdentityDependencies: TmuxServerIdentityDependencies | undefined,
  typed: string,
): Promise<"sent" | "none" | "unknown"> {
  const observation = await capturePaneObservation(paneId, {
    operation: "submitted-evidence",
    tmuxServerIdentity: identity,
    serverIdentityDependencies,
  });
  if (!observation.ok) return "unknown";
  if (
    paneHasActiveTask(observation.captured) ||
    paneTailContainsLiteralLine(observation.captured, typed)
  )
    return "sent";
  return "none";
}

/**
 * Presses Enter for the text `typed` on the input line, at most INPUT_SUBMIT_ATTEMPTS times. Each round checks
 * the pane first. The text counts as submitted when it leaves the field and the pane shows that Enter sent it.
 * Without that evidence it is `vanished`: it may have been sent or deleted.
 */
async function submitTypedText(
  paneId: string,
  identity: TmuxServerIdentity,
  serverIdentityDependencies: TmuxServerIdentityDependencies | undefined,
  typed: string,
  protectDraft: boolean,
): Promise<GuardedInputResult> {
  for (let round = 1; round <= INPUT_SUBMIT_ATTEMPTS; round++) {
    // The typed text is on the input line now: a numbered line that echoes it is not a choice dialog.
    const blockReason = await paneInputBlockReason(
      paneId,
      identity,
      serverIdentityDependencies,
      typed,
    );
    if (blockReason === "agent_not_running")
      return { kind: "uncertain", cause: "returned_false" };
    if (blockReason) return { kind: "held" };
    const before = await readInputField(paneId, identity);
    // A person added text to ours in the field: Enter would send their text too.
    const addition = protectDraft ? humanAdditionHash(before, typed) : undefined;
    if (addition !== undefined) return { kind: "held", draftSha256: addition };
    const enter = await runGuardedNativeTmuxCommand(
      identity,
      tmuxCommandString(["send-keys", "-t", paneId, "Enter"]),
      paneId,
    );
    if (enter.outcome === "unknown") return { kind: "uncertain", cause: "threw" };
    if (enter.outcome === "not_executed") return { kind: "held" };
    if (before.kind === "unknown") return { kind: "submitted" };
    let last: PaneInputField = before;
    let sawWaiting = false;
    for (let waited = 0; waited < INPUT_SUBMIT_WAIT_MS; waited += INPUT_SUBMIT_POLL_MS) {
      await sleep(INPUT_SUBMIT_POLL_MS);
      last = await readInputField(paneId, identity);
      if (last.kind === "unknown") return { kind: "submitted" };
      if (inputTextWaits(last, before, typed)) sawWaiting = true;
    }
    // Still waiting after this round: the next round presses Enter once more; after the last round, held.
    if (inputTextWaits(last, before, typed)) continue;
    // The text left the field. Enter sent it when the pane shows it; otherwise it may be sent or deleted.
    if (before.kind === "text" || sawWaiting) {
      const evidence = await submittedEvidence(paneId, identity, serverIdentityDependencies, typed);
      if (evidence === "sent") return { kind: "submitted" };
      // Not typed again: it may already have been sent.
      return { kind: "uncertain", cause: "vanished" };
    }
    return { kind: "uncertain", cause: "returned_false" };
  }
  return { kind: "held" };
}

/** Outcome of one guarded input. `held` leaves the text in the field, where the next attempt finds it. */
type GuardedInputResult =
  | { kind: "submitted" }
  | {
      kind: "not_attempted";
      reason: PaneInputBlockReason | "pane_input_busy" | "leader_draft_pending";
      /** With `leader_draft_pending`: the hash of the draft in the field. */
      draftSha256?: string;
    }
  | {
      kind: "held";
      /** When a person added text to ours: the hash of the whole field. */
      draftSha256?: string;
    }
  // vanished: the text left the field after Enter and the pane shows no sign it was sent. It may have been sent or deleted.
  | { kind: "uncertain"; cause: "returned_false" | "threw" | "vanished" };

/** The text left the field after Enter, and the pane shows no sign that it was sent. */
function textVanished(result: GuardedInputResult): boolean {
  return result.kind === "uncertain" && result.cause === "vanished";
}

type TypeAndSubmitRequest = DirectMailboxEffectOptions & {
  paneId: string;
  text: string;
  identity: TmuxServerIdentity;
  lockWaitMs: number;
  serverIdentityDependencies?: TmuxServerIdentityDependencies;
  /** Leader panel: hold the text while a draft or a person's added text is in the field. */
  protectDraft?: boolean;
};

/** The steps of one guarded input. They run while the pane's input lock is held. */
async function typeAndSubmitSteps(
  request: TypeAndSubmitRequest,
): Promise<GuardedInputResult> {
  const { paneId, text, identity, serverIdentityDependencies } = request;
  const protectDraft = request.protectDraft === true;
  const blockReason = await paneInputBlockReason(
    paneId,
    identity,
    serverIdentityDependencies,
  );
  if (blockReason) return { kind: "not_attempted", reason: blockReason };
  let field = await readInputField(paneId, identity);
  const recordHash = readPaneInputRecord(identity, paneId)?.typed_sha256;
  const typedHash = paneInputHash(text);
  if (inputFieldIsExactly(field, text)) {
    if (protectDraft) setPaneWait(identity, paneId, undefined);
    return submitTypedText(paneId, identity, serverIdentityDependencies, text, protectDraft);
  }
  if (request.mode === "submit_only") {
    // Our text with more in the field, or a paste placeholder, belongs to someone else: Enter would send it too.
    if (
      field.kind === "text" &&
      (field.text.includes(PASTED_TEXT_MARKER) || inputFieldHolds(field, text))
    ) {
      const addition = protectDraft ? humanAdditionHash(field, text) : undefined;
      return addition === undefined ? { kind: "held" } : { kind: "held", draftSha256: addition };
    }
    // Our text left the field after an earlier send. It is typed again only when the pane shows no sign that Enter sent it
    // and the field is empty: an unreadable field, or someone else's text in it, could take the typed text too.
    if (recordHash === typedHash) {
      const evidence = await submittedEvidence(paneId, identity, serverIdentityDependencies, text);
      if (evidence === "sent") return { kind: "submitted" };
      if (evidence === "unknown" || field.kind !== "empty") return { kind: "held" };
    }
  }
  // Residue: an earlier OMC text still sits in the field. Enter clears it before our text is typed.
  if (
    field.kind === "text" &&
    recordHash !== undefined &&
    paneInputHash(field.text) === recordHash
  ) {
    const residue = await submitTypedText(
      paneId,
      identity,
      serverIdentityDependencies,
      field.text,
      protectDraft,
    );
    // An earlier OMC text that vanished after Enter is not this text's outcome: it is typed as before.
    if (residue.kind !== "submitted" && !textVanished(residue))
      return { kind: "not_attempted", reason: "pane_input_busy" };
    field = await readInputField(paneId, identity);
  }
  // Someone's unsent draft: nothing is typed, so the text stays out of the field until it is gone.
  const draft = protectDraft ? draftHash(field, text, recordHash) : undefined;
  if (draft !== undefined)
    return { kind: "not_attempted", reason: "leader_draft_pending", draftSha256: draft };
  if (protectDraft && field.kind !== "unknown") setPaneWait(identity, paneId, undefined);
  setTypedHash(identity, paneId, typedHash);
  const literal = await runGuardedNativeTmuxCommand(
    identity,
    tmuxCommandString(["send-keys", "-t", paneId, "-l", "--", text]),
    paneId,
  );
  if (literal.outcome === "not_executed") {
    setTypedHash(identity, paneId, undefined);
    return { kind: "not_attempted", reason: "mailbox_membership_unresolvable" };
  }
  if (literal.outcome === "unknown")
    return { kind: "uncertain", cause: "returned_false" };
  for (
    let waited = 0;
    waited < INPUT_RENDER_WAIT_MS;
    waited += INPUT_RENDER_POLL_MS
  ) {
    await sleep(INPUT_RENDER_POLL_MS);
    field = await readInputField(paneId, identity);
    if (field.kind === "unknown" || inputFieldHolds(field, text)) break;
  }
  return submitTypedText(paneId, identity, serverIdentityDependencies, text, protectDraft);
}

/**
 * Types `text` into the pane's input field and submits it, under the pane's input lock. A leader send that finds a
 * draft, without `retry`, runs again after the lock is released, up to DRAFT_RETRY_LIMIT times.
 */
async function typeAndSubmitGuarded(
  request: TypeAndSubmitRequest,
): Promise<GuardedInputResult> {
  const retriesDraft = request.protectDraft === true && request.retry !== true;
  for (let run = 0; ; run += 1) {
    const outcome = await withPaneInputLock(
      request.identity.socket_path,
      request.paneId,
      request.lockWaitMs,
      async () => {
        const result = await typeAndSubmitSteps(request);
        // A text that left the field leaves no hash for the next text to take for residue.
        const left = result.kind === "submitted" || textVanished(result);
        if (left) setTypedHash(request.identity, request.paneId, undefined);
        if (request.protectDraft !== true) return { result, notify: undefined };
        if (left) setPaneWait(request.identity, request.paneId, undefined);
        return {
          result,
          notify: recordLeaderWait(request.identity, request.paneId, result),
        };
      },
    );
    if (outcome === PANE_INPUT_BUSY)
      return { kind: "not_attempted", reason: "pane_input_busy" };
    if (outcome.notify !== undefined) await alertBlockedLeader(outcome.notify);
    const drafted =
      outcome.result.kind === "not_attempted" &&
      outcome.result.reason === "leader_draft_pending";
    if (!retriesDraft || !drafted || run >= DRAFT_RETRY_LIMIT) return outcome.result;
    await sleep(DRAFT_RETRY_WAIT_MS);
  }
}

export type PaneInputBlockReason =
  | "mailbox_membership_unresolvable"
  | "codex_workspace_untrusted"
  | "cursor_workspace_untrusted"
  | "trust_prompt_pending"
  | "shell_mode_open"
  | "choice_dialog_open"
  | "pane_in_copy_mode"
  | "agent_not_running";

async function paneInputBlockReason(
  paneId: string,
  tmuxServerIdentity: TmuxServerIdentity,
  serverIdentityDependencies?: TmuxServerIdentityDependencies,
  typedText?: string,
): Promise<PaneInputBlockReason | undefined> {
  const observation = await capturePaneObservation(paneId, {
    operation: "guarded-notification",
    tmuxServerIdentity,
    ...(serverIdentityDependencies ? { serverIdentityDependencies } : {}),
  });
  if (!observation.ok || !observation.captured.trim())
    return "mailbox_membership_unresolvable";
  // Guarded input never answers a trust dialog: typed text and Enter would
  // land on whatever choice is focused (Claude focuses "No, exit").
  const trustPrompt = detectPaneTrustPromptKind(observation.captured);
  if (trustPrompt === "codex_directory") return "codex_workspace_untrusted";
  if (trustPrompt === "cursor_workspace_trust")
    return "cursor_workspace_untrusted";
  if (trustPrompt) return "trust_prompt_pending";
  const field = readPaneInputField(observation.captured);
  // Bash mode in a recognized Claude field: typed text would run as a shell command.
  if (field.kind !== "unknown" && field.agent === "claude" && field.shell)
    return "shell_mode_open";
  // A recognized Claude field shows "1. fix tests" as typed text, not as a choice dialog.
  const inClaudeField = field.kind !== "unknown" && field.agent === "claude";
  if (
    !inClaudeField &&
    paneShowsChoiceDialog(observation.captured, undefined, typedText)
  )
    return "choice_dialog_open";
  if (
    (await paneCopyModeObservation(
      paneId,
      tmuxServerIdentity,
      serverIdentityDependencies,
    )) === true
  )
    return "pane_in_copy_mode";
  // Only a proven exit refuses: a wrapper script or an unreadable process table keeps delivery.
  if (await paneShowsShell(paneId, tmuxServerIdentity)) return "agent_not_running";
  return undefined;
}

/** Whether the provider has exited and its shell is the pane's foreground program. Only a proven exit counts. */
async function paneShowsShell(
  paneId: string,
  tmuxServerIdentity: TmuxServerIdentity,
): Promise<boolean> {
  // The Windows process check knows only Claude, so its "false" is no proof for other providers.
  if (process.platform === "win32") return false;
  try {
    // Lazy import: tmux-detector imports this module, so a static import would form a cycle.
    const { providerRunningInPaneAsync } = await import(
      "../features/rate-limit-wait/tmux-detector.js"
    );
    return (
      (await providerRunningInPaneAsync(paneId, tmuxServerIdentity.socket_path)) === false
    );
  } catch {
    return false;
  }
}

/** Test seams for the pane process tree functions; production callers pass none. */
export interface PaneProcessTreeDependencies {
  readProcessRecords?: () => Promise<Map<number, { ppid: number }>>;
  processIdentity?: (pid: number) => string | null;
  hasEnded?: (pid: number) => boolean;
  killProcess?: (pid: number, signal: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * What terminating a pane's process tree proved. `exited`: every descendant was shown to have ended.
 * `unverifiable`: at least one descendant was not shown to have ended, or there was no tree to read.
 */
export interface PaneTreeTermination {
  outcome: "exited" | "unverifiable";
  /** The descendants not shown to have ended, in the breadth-first order of the capture. */
  survivors: number[];
}

const PANE_TREE_CHECK_MS = 50;
const PANE_TREE_TERM_CHECKS = 40;
const PANE_TREE_KILL_CHECKS = 20;

/** The descendants of a pane's root process with the start identity each had when the process table was read. */
export interface PaneProcessTree {
  panePid: number;
  /** Breadth first from the pane's root process: the reverse order is deepest first. */
  pids: number[];
  startIdentities: Map<number, string | null>;
}

/**
 * Opt-in (`OMC_TEAM_KILL_PANE_TREE=1`), first half: reads the descendants of the
 * pane's root process, found by parent PID regardless of session or process
 * group, and the process start identity of each (a descendant is kept only
 * when a second read of the process table shows the parent it had in the
 * first and that parent is the pane's root process or a descendant kept in the
 * same way, so a PID reused in between is not recorded, nor is a process below
 * one that was replaced, and only when the pane's root process is, after those
 * reads, still the same live process it was at the start, with a readable start
 * identity). It only reads and signals nothing, so a caller can take it before an
 * action that detaches descendants from the pane (the termination of the
 * worker's provider) and hand it to `terminatePaneProcessTree` later. Returns null, before any tmux or `ps`
 * call, when the variable is not `1`; also null when nothing can be read or
 * the pane has no descendants.
 */
export async function capturePaneProcessTree(
  identity: TmuxServerIdentity,
  paneId: string,
  dependencies: PaneProcessTreeDependencies = {},
): Promise<PaneProcessTree | null> {
  if (!paneTreeKillEnabled()) return null;
  try {
    // The pane's root process as tmux reports it now: its PID, or null when the pane is dead or cannot be read.
    const readPaneRoot = async (): Promise<number | null> => {
      const result = await runGuardedNativeTmuxCommand(
        identity,
        tmuxCommandString([
          "display-message",
          "-p",
          "-t",
          paneId,
          "#{pane_pid} #{pane_dead}",
        ]),
        paneId,
      );
      if (result.outcome !== "executed") return null;
      for (const line of result.stdout.split(/\r?\n/)) {
        const match = line.trim().match(/^([1-9]\d*) ([01])$/);
        if (match) return match[2] === "0" ? Number(match[1]) : null;
      }
      return null;
    };
    const panePid = await readPaneRoot();
    if (panePid === null || panePid <= 1 || panePid === process.pid) {
      return null;
    }
    const readRecords = dependencies.readProcessRecords ?? readProcessRecords;
    const readIdentity =
      dependencies.processIdentity ?? currentStrictProcessStartIdentity;
    const identityOf = (pid: number): string | null => {
      try {
        return readIdentity(pid);
      } catch {
        return null;
      }
    };
    const rootIdentity = identityOf(panePid);
    if (rootIdentity === null) return null;
    const records = await readRecords();
    const byParent = new Map<number, number[]>();
    for (const [pid, record] of records) {
      const children = byParent.get(record.ppid) ?? [];
      children.push(pid);
      byParent.set(record.ppid, children);
    }
    const pids: number[] = [];
    const seen = new Set<number>([panePid]);
    const queue = [...(byParent.get(panePid) ?? [])];
    for (const pid of queue) seen.add(pid);
    while (queue.length > 0) {
      const pid = queue.shift()!;
      pids.push(pid);
      for (const child of byParent.get(pid) ?? []) {
        if (!seen.has(child)) {
          seen.add(child);
          queue.push(child);
        }
      }
    }
    if (pids.length === 0) return null;
    const startIdentities = new Map<number, string | null>();
    for (const pid of pids) startIdentities.set(pid, identityOf(pid));
    // The identities above were read after the process table. A PID that exited and was reused in between is recorded under the
    // identity of its new process; a second read of the table shows it with another parent (or not at all), so only a PID that
    // still has the parent it had in the first read is kept. That check alone is not enough for a process below one that was
    // replaced: if an intermediate process and its child both exited, an unrelated process can take the parent's PID (another parent,
    // so it is dropped) and start a child that takes the child's PID, which again has the parent number the old child had. So the
    // second table is walked from the pane's root, in the breadth first order of the first read (a parent comes before its children):
    // a PID is kept only when its parent is the root or a PID kept before it, and has the same parent in both reads. Every kept PID
    // then has an unbroken chain of kept ancestors up to the root in the second table, the one read after the identities.
    const again = await readRecords();
    const keptSet = new Set<number>([panePid]);
    const kept: number[] = [];
    for (const pid of pids) {
      const parent = records.get(pid)?.ppid;
      if (parent !== undefined && again.get(pid)?.ppid === parent && keptSet.has(parent)) {
        keptSet.add(pid);
        kept.push(pid);
      }
    }
    if (kept.length === 0) return null;
    // Everything above rests on the root PID of the first read being the pane's root process the whole time. If the pane's process
    // exited and its PID was reused after that read, the children of the new process would pass as the pane's descendants, with start
    // identities that are valid for unrelated processes. So the root is revalidated after the last read: the pane must still report
    // the same PID and not be dead (tmux reaps the root before it reports the pane dead, and a PID is not reused before the root is
    // reaped, so the PID was the pane's root throughout), and the process on that PID must have the start identity read at the
    // beginning (a pane respawned onto the same PID in between has another one). A root whose identity cannot be read, at the beginning
    // or now, gives no tree: without it the incarnation cannot be checked and nothing is signalled.
    if ((await readPaneRoot()) !== panePid) return null;
    if (identityOf(panePid) !== rootIdentity) return null;
    return { panePid, pids: kept, startIdentities };
  } catch {
    /* reading the tree must not block the pane kill */
    return null;
  }
}

/**
 * Second half: terminates the descendants captured by `capturePaneProcessTree`.
 * A PID is signalled only when its process start identity was readable when the
 * tree was captured and is the same now, so a PID that was reused in between is
 * never hit, and a PID whose identity cannot be read is not signalled. The
 * descendants that pass get SIGTERM, deepest first. Then the PIDs that have not
 * ended are checked every 50 ms, up to 40 times; the ones still alive with an
 * unchanged identity get SIGKILL, and are checked every 50 ms, up to 20 times.
 * The pane's root process and this process are never signalled. A PID reused in
 * the remaining windows is still possible: each identity check and the signal
 * that follows are not atomic (no pidfd). Errors are swallowed so that the pane
 * kill still runs.
 *
 * A PID has ended when `hasEnded` says so, or when its identity now differs from
 * the captured one. A PID whose identity cannot be read has not been shown to
 * end, so it is a survivor. Without a tree the outcome is unverifiable with no
 * survivors.
 */
export async function terminatePaneProcessTree(
  tree: PaneProcessTree | null,
  dependencies: PaneProcessTreeDependencies = {},
): Promise<PaneTreeTermination> {
  if (!tree) return { outcome: "unverifiable", survivors: [] };
  const candidates = tree.pids.filter(
    (pid) => pid > 1 && pid !== process.pid && pid !== tree.panePid,
  );
  try {
    const readIdentity =
      dependencies.processIdentity ?? currentStrictProcessStartIdentity;
    const killProcess =
      dependencies.killProcess ?? ((pid, signal) => process.kill(pid, signal));
    const hasEnded = dependencies.hasEnded ?? hasProcessEnded;
    const sleep =
      dependencies.sleep ??
      ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const stateOf = (pid: number): "ended" | "live" | "unknown" => {
      if (hasEnded(pid)) return "ended";
      const recorded = tree.startIdentities.get(pid);
      if (!recorded) return "unknown";
      let now: string | null;
      try {
        now = readIdentity(pid);
      } catch {
        return "unknown";
      }
      if (now === null) return "unknown";
      return now === recorded ? "live" : "ended";
    };
    // Each check comes after a wait; the wait ends early once none of the PIDs is left.
    const waitForEnd = async (pids: number[], checks: number): Promise<void> => {
      let remaining = pids;
      for (let check = 0; check < checks && remaining.length > 0; check++) {
        await sleep(PANE_TREE_CHECK_MS);
        remaining = remaining.filter((pid) => stateOf(pid) !== "ended");
      }
    };
    // The identity of a PID is read and its signal sent before the next PID is looked at, so each signal rests on a check made just before it.
    const signalIfLive = (pid: number, signal: "SIGTERM" | "SIGKILL"): boolean => {
      if (stateOf(pid) !== "live") return false;
      try {
        killProcess(pid, signal);
      } catch {
        /* already exited, or still alive: the checks below decide */
      }
      return true;
    };
    const termSent: number[] = [];
    for (const pid of [...candidates].reverse()) {
      if (signalIfLive(pid, "SIGTERM")) termSent.push(pid);
    }
    await waitForEnd(termSent, PANE_TREE_TERM_CHECKS);
    const killed: number[] = [];
    for (const pid of termSent) {
      if (signalIfLive(pid, "SIGKILL")) killed.push(pid);
    }
    await waitForEnd(killed, PANE_TREE_KILL_CHECKS);
    const survivors = candidates.filter((pid) => stateOf(pid) !== "ended");
    return {
      outcome: survivors.length === 0 ? "exited" : "unverifiable",
      survivors,
    };
  } catch {
    /* terminating the tree must not block the pane kill; nothing is known to have ended */
    return { outcome: "unverifiable", survivors: candidates };
  }
}

/**
 * Writes one line naming the descendants that may still run after the signals were sent, also when the pane was not closed. The survivors
 * of all results are merged; repeated PIDs and those that have ended since are dropped. Nothing is written when none remain.
 */
export function warnPaneTreeSurvivors(
  workerName: string,
  results: PaneTreeTermination[],
): void {
  const pids = [...new Set(results.flatMap((result) => result.survivors))].filter(
    (pid) => !hasProcessEnded(pid),
  );
  if (pids.length === 0) return;
  const list = pids.join(",");
  const check =
    process.platform === "win32" ? `Get-Process -Id ${list}` : `ps -p ${list}`;
  console.warn(
    `[OMC] ${workerName}: these processes started in its pane may still be running: ${list}. Check them with: ${check}`,
  );
}

function readProcessRecords(): Promise<Map<number, { ppid: number }>> {
  // Native Windows has no `ps`: its parent links come from Win32_Process, one powershell call per read (see windows-process-table.ts).
  if (process.platform === "win32") return readWindowsProcessRecords();
  return execFileAsync("ps", ["-eo", "pid=,ppid="], { timeout: 2e3 }).then(
    (result) => {
      const records = new Map<number, { ppid: number }>();
      for (const line of result.stdout.split(/\r?\n/)) {
        const match = line.trim().match(/^(\d+)\s+(\d+)\s*$/);
        if (!match) continue;
        const pid = Number(match[1]);
        const ppid = Number(match[2]);
        if (pid > 0) records.set(pid, { ppid });
      }
      return records;
    },
    () => new Map<number, { ppid: number }>(),
  );
}

/**
 * Closes a worker's pane. A tmux pane's descendants are terminated first, and that result is returned. Returns null for herdr and cmux,
 * which have no pane process tree here.
 */
export async function killOwnedWorkerPane(
  ownership: WorkerPaneOwnership,
): Promise<PaneTreeTermination | null> {
  if (ownership.paneId === ownership.leaderPaneId) {
    throw new Error("owned_pane_leader_excluded");
  }
  if (ownership.reservedPaneIds.includes(ownership.paneId)) {
    throw new Error("owned_pane_reserved_excluded");
  }
  if (ownership.provider === "tmux") {
    if (!isValidTmuxServerIdentity(ownership.tmuxServerIdentity)) {
      throw new Error("owned_pane_tmux_server_identity_missing");
    }
    const serverState = await observeTmuxServerIdentity(
      ownership.tmuxServerIdentity,
    );
    if (serverState === "dead") return { outcome: "unverifiable", survivors: [] };
    if (serverState !== "matching") {
      throw new Error("owned_pane_tmux_server_identity_unknown");
    }
  }

  const membershipTarget = {
    provider: ownership.provider,
    providerTarget: ownership.providerTarget,
    recipient: "worker",
    recipientRole: "worker",
    paneId: ownership.paneId,
    ...(ownership.provider === "tmux"
      ? { tmuxServerIdentity: ownership.tmuxServerIdentity }
      : {}),
  } as MailboxNotificationTarget;
  const membership = await verifyTeamTargetOwnership(membershipTarget);
  if (membership.kind !== "owned")
    throw new Error("owned_pane_membership_unverified");
  if (ownership.provider === "herdr") {
    // Herdr panes close through the Herdr engine, not the guarded tmux
    // kill-pane (which would dereference an undefined tmux server identity
    // and fail owned_pane_tmux_server_guard_failed). This is the teardown
    // used by spawnOwnedWorkerInPane's failure handler and v2 startup
    // rollback, so herdrClosePane must run before any tmux-only fallback.
    await herdrClosePane(ownership.paneId);
    return null;
  }
  if (ownership.provider === "cmux") {
    await cmuxCloseSurface(ownership.paneId);
    return null;
  }
  const tree = await capturePaneProcessTree(
    ownership.tmuxServerIdentity!,
    ownership.paneId,
  );
  // The pane may have left its target and been respawned between the proof above and the read: the tree is then the one of a
  // replacement, so it is signalled only when the pane shows to be a pane of the team after the read as well.
  if (
    tree &&
    (await verifyTeamTargetOwnership(membershipTarget)).kind !== "owned"
  )
    throw new Error("owned_pane_membership_unverified");
  const termination = await terminatePaneProcessTree(tree);
  const result = await runGuardedNativeTmuxCommand(
    ownership.tmuxServerIdentity!,
    tmuxCommandString(["kill-pane", "-t", ownership.paneId]),
    ownership.paneId,
  );
  if (result.outcome !== "executed") {
    // The tree is already terminated and the pane is still there: its survivors are reported here, since the caller gets no result.
    warnPaneTreeSurvivors(`pane ${ownership.paneId}`, [termination]);
    throw new Error("owned_pane_tmux_server_guard_failed");
  }
  return termination;
}

export interface WaitForPaneReadyOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  attemptAlreadyFenced?: boolean;
  provider?: CliAgentType;
  tmuxServerIdentity?: TmuxServerIdentity;
}

export interface WaitForStartupPaneReadyOptions extends WaitForPaneReadyOptions {
  // Set only when the caller resumes a conversation: Claude's "Resume this conversation?" offer is answered only then.
  resumeChoice?: boolean;
}

export async function waitForPaneReady(
  paneId: string,
  opts: WaitForPaneReadyOptions = {},
): Promise<boolean> {
  if (
    !isCmuxSurfaceTarget(paneId) &&
    !isHerdrPaneId(paneId) &&
    !opts.tmuxServerIdentity
  )
    return false;
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && (opts.timeoutMs ?? 0) > 0
      ? Number(opts.timeoutMs)
      : 30_000;
  const pollIntervalMs =
    Number.isFinite(opts.pollIntervalMs) && (opts.pollIntervalMs ?? 0) > 0
      ? Number(opts.pollIntervalMs)
      : 250;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const captured = await capturePaneAsync(paneId, {
      tmuxServerIdentity: opts.tmuxServerIdentity,
    });
    if (
      paneLooksReady(captured, opts.provider) &&
      !paneHasActiveTask(captured, opts.provider)
    ) {
      return true;
    }
    await sleep(pollIntervalMs);
  }

  console.warn(
    `[tmux-session] waitForPaneReady: pane ${paneId} timed out after ${timeoutMs}ms ` +
      `(set OMC_TEAM_READY_TIMEOUT_MS to tune)`,
  );
  return false;
}

function paneTailContainsLiteralLine(captured: string, text: string): boolean {
  return normalizeTmuxCapture(captured).includes(normalizeTmuxCapture(text));
}

/**
 * Whether `message` still sits in the agent's input field. Where the field cannot be read, the pane tail decides.
 */
function messageStillUnsent(captured: string, message: string): boolean {
  const field = readPaneInputField(captured);
  if (field.kind === "unknown")
    return paneTailContainsLiteralLine(captured, message);
  return inputFieldHolds(field, message);
}

/**
 * @internal Exported for testing only.
 */
export async function paneCopyModeObservation(
  paneId: string,
  tmuxServerIdentity?: TmuxServerIdentity,
  serverIdentityDependencies?: TmuxServerIdentityDependencies,
): Promise<boolean | null> {
  // Herdr panes have no tmux copy mode, and pane read answers regardless of
  // the pane's scroll state. Reporting a definitive false (not null) keeps
  // Herdr startup contexts out of the tmux-only readiness checks; null would
  // fail waitForStartupPaneReady with copy_mode_unknown before the pane is
  // ever captured.
  if (isHerdrPaneId(paneId)) return false;
  if (isCmuxSurfaceTarget(paneId)) return false;
  if (!tmuxServerIdentity) return null;
  if (
    !isValidTmuxServerIdentity(tmuxServerIdentity) ||
    (await observeTmuxServerIdentity(
      tmuxServerIdentity,
      serverIdentityDependencies,
    )) !== "matching"
  )
    return null;
  try {
    const result = await tmuxCmdAsync(
      tmuxArgsForIdentity(tmuxServerIdentity, [
        "display-message",
        "-t",
        paneId,
        "-p",
        "#{pane_in_mode}",
      ]),
      { timeout: 2_000, stripTmux: true },
    );
    if (result.stderr.trim()) return null;
    if (
      (await observeTmuxServerIdentity(
        tmuxServerIdentity,
        serverIdentityDependencies,
      )) !== "matching"
    )
      return null;
    const state = result.stdout.trim();
    return state === "1" ? true : state === "0" ? false : null;
  } catch (error) {
    logWorkerSpawnDiagnostic(
      `pane query failed operation=copy-mode pane=${safePaneDiagnosticToken(paneId)} error=${JSON.stringify(redactBoundedDiagnostic(error))}`,
    );
    return null;
  }
}

async function paneInCopyMode(paneId: string): Promise<boolean> {
  return (await paneCopyModeObservation(paneId)) ?? false;
}

export type StartupPaneReadyResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "attempt_inactive"
        | "ownership_mismatch"
        | "copy_mode"
        | "copy_mode_unknown"
        | "capture_failed"
        | "selector_unsupported"
        | "selector_persistent"
        | "cursor_workspace_untrusted"
        | "codex_workspace_untrusted"
        | "codex_resume_picker_active"
        | "claude_bypass_permissions_consent_required"
        | "claude_directory_consent_required"
        | "claude_onboarding_required"
        | "claude_resume_choice_pending"
        | "pane_busy"
        | "provider_exited"
        | "readiness_timeout";
    };

async function sendLiteralPaneText(
  paneId: string,
  text: string,
  tmuxServerIdentity?: TmuxServerIdentity,
): Promise<void> {
  if (isHerdrPaneId(paneId)) {
    await herdrSendPrompt(paneId, text);
    return;
  }
  if (isCmuxSurfaceTarget(paneId)) {
    await cmuxSendSurface(paneId, text);
    return;
  }
  if (!tmuxServerIdentity) throw new Error("tmux_server_identity_missing");
  if (
    !isValidTmuxServerIdentity(tmuxServerIdentity) ||
    (await observeTmuxServerIdentity(tmuxServerIdentity)) !== "matching"
  ) {
    throw new Error("tmux_server_identity_unverified");
  }
  const result = await runGuardedNativeTmuxCommand(
    tmuxServerIdentity,
    tmuxCommandString(["send-keys", "-t", paneId, "-l", "--", text]),
    paneId,
  );
  if (result.outcome !== "executed")
    throw new Error("tmux_server_guard_failed");
}

async function startupContextIsActive(
  context: StartupPaneContext,
  attemptAlreadyFenced = false,
): Promise<boolean> {
  if (
    context.ownership.provider === "tmux" &&
    !isValidTmuxServerIdentity(context.ownership.tmuxServerIdentity)
  )
    return false;
  return (
    context.ownership.paneId === context.attempt.pane_id &&
    context.provider === context.attempt.provider &&
    (await isWorkerLaunchAttemptAccepted(context.attempt)) &&
    (attemptAlreadyFenced ||
      (await isWorkerLaunchAttemptCurrent(context.attempt)))
  );
}

// The pane outlives its provider: after an exit it shows the user's shell,
// whose prompt can read as the provider's idle prompt. Only `dead` refuses
// input; `unknown` (cmux, missing receipts) keeps the pane-text path.
export async function startupProviderExited(
  context: StartupPaneContext,
): Promise<boolean> {
  return (await observeWorkerLaunchProvider(context.attempt)) === "dead";
}

// A Down sent 530ms after the trust dialog drew took effect (recording E0).
const CLAUDE_TRUST_DOWN_RESEND_MS = 1_000;
// How long the wait reads the screen after Enter answered "Resume this conversation?".
const CLAUDE_RESUME_CHOICE_GRACE_MS = 5_000;

/** Startup commands longer than this are refused before the screen is touched. */
const STARTUP_COMMAND_MAX_LENGTH = 200;

export type StartupScreenBlockReason =
  | "attempt_inactive"
  | "provider_exited"
  | "copy_mode_unknown"
  | "copy_mode"
  | "capture_failed";

export type StartupScreenRead =
  | { ok: true; captured: string }
  | { ok: false; reason: StartupScreenBlockReason };

/**
 * The screen a startup command is read from and typed into. `read` answers
 * with the screen text, or with the reason the screen must not be used.
 * `operation` only labels the capture for diagnostics.
 */
export interface StartupScreen {
  provider: CliAgentType;
  label: string;
  read(operation: string): Promise<StartupScreenRead>;
  type(text: string): Promise<void>;
  key(key: "Enter" | "Down"): Promise<void>;
}

export interface StartupScreenWaitOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  resumeChoice?: boolean;
}

function startupOwnershipMismatch(context: StartupPaneContext): boolean {
  return (
    context.ownership.paneId !== context.attempt.pane_id ||
    context.provider !== context.attempt.provider
  );
}

/**
 * The startup screen of a local worker pane. It keeps the attempt fence and
 * the copy-mode and capture checks that local startup has always made.
 */
function localStartupScreen(
  context: StartupPaneContext,
  attemptAlreadyFenced: boolean,
): StartupScreen {
  const { ownership } = context;
  return {
    provider: context.provider,
    label: `pane=${safePaneDiagnosticToken(ownership.paneId)} attempt=${context.attempt.attempt_id.slice(0, 12)}`,
    async read(operation) {
      if (!(await startupContextIsActive(context, attemptAlreadyFenced)))
        return { ok: false, reason: "attempt_inactive" };
      if (await startupProviderExited(context))
        return { ok: false, reason: "provider_exited" };
      const copyMode = await paneCopyModeObservation(
        ownership.paneId,
        ownership.tmuxServerIdentity,
      );
      if (copyMode === null) return { ok: false, reason: "copy_mode_unknown" };
      if (copyMode) return { ok: false, reason: "copy_mode" };
      const observation = await capturePaneObservation(ownership.paneId, {
        operation,
        ...(ownership.provider === "tmux"
          ? { tmuxServerIdentity: ownership.tmuxServerIdentity }
          : {}),
      });
      if (!observation.ok) return { ok: false, reason: "capture_failed" };
      return { ok: true, captured: observation.captured };
    },
    async type(text) {
      await sendLiteralPaneText(ownership.paneId, text, ownership.tmuxServerIdentity);
    },
    async key(key) {
      await sendTeamPaneKey(ownership.paneId, key, ownership.tmuxServerIdentity);
    },
  };
}

export async function waitForStartupPaneReady(
  context: StartupPaneContext,
  opts: WaitForStartupPaneReadyOptions = {},
): Promise<StartupPaneReadyResult> {
  if (startupOwnershipMismatch(context)) {
    return { ok: false, reason: "ownership_mismatch" };
  }
  return waitForStartupScreen(
    localStartupScreen(context, opts.attemptAlreadyFenced ?? false),
    opts,
  );
}

/**
 * Waits until the startup screen is ready for the startup command, answering
 * the startup dialogs that may come first. Nothing is typed here.
 */
export async function waitForStartupScreen(
  screen: StartupScreen,
  opts: StartupScreenWaitOptions = {},
): Promise<StartupPaneReadyResult> {
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && (opts.timeoutMs ?? 0) > 0
      ? Number(opts.timeoutMs)
      : 30_000;
  const pollIntervalMs =
    Number.isFinite(opts.pollIntervalMs) && (opts.pollIntervalMs ?? 0) > 0
      ? Number(opts.pollIntervalMs)
      : 250;
  const deadline = Date.now() + timeoutMs;
  const handledSelectors = new Set<PaneTrustPromptKind | ClaudeStartupDialogKind>();
  let claudeTrustDownSentAt = -Infinity;
  // Set right after Enter answers Claude's trust dialog: the pane is read once
  // more even when that Enter went out at the last poll before the deadline.
  let readAfterTrustAnswer = false;
  // Enter answers "Resume this conversation?" at most once. While the grace
  // after it is open, the wait keeps reading past the deadline.
  let resumeEnterAt: number | null = null;
  let resumeGraceOpen = false;

  while (Date.now() < deadline || readAfterTrustAnswer || resumeGraceOpen) {
    readAfterTrustAnswer = false;
    const read = await screen.read("startup-readiness");
    if (!read.ok) return { ok: false, reason: read.reason };
    const captured = read.captured;
    const selector =
      (screen.provider === "claude"
        ? detectClaudeStartupDialog(captured, { resumeChoice: opts.resumeChoice })
        : null) ??
      detectPaneTrustPromptKind(captured, screen.provider);
    if (selector === "claude_resume_choice") {
      // The same conversation is what the user asked for, so "Resume" gets one
      // Enter. Any other option gets no key. A window still drawn when the
      // grace after that Enter ends is reported, not waited out.
      const focus = claudeResumeChoiceFocus(captured);
      if (
        focus !== "resume" ||
        (resumeEnterAt !== null &&
          (!resumeGraceOpen || Date.now() - resumeEnterAt >= CLAUDE_RESUME_CHOICE_GRACE_MS))
      )
        return { ok: false, reason: "claude_resume_choice_pending" };
      if (resumeEnterAt === null) {
        await screen.key("Enter");
        resumeEnterAt = Date.now();
        resumeGraceOpen = true;
      }
      await sleep(pollIntervalMs);
      continue;
    }
    resumeGraceOpen = false;
    if (selector) {
      // This Codex dialog persists workspace trust and can enable folder
      // settings. Never type a task or grant that trust on the user's behalf.
      if (selector === "codex_directory")
        return { ok: false, reason: "codex_workspace_untrusted" };
      // Codex 0.177.3+ shows a resume picker when earlier sessions exist. The
      // default choice moves the worker to another folder and prevents task
      // execution. Never accept the picker's default on the user's behalf.
      if (selector === "codex_resume_picker")
        return { ok: false, reason: "codex_resume_picker_active" };
      // cursor-agent's workspace-trust banner has no selectable answer and the
      // process is already gone, so there is nothing to drive. Report it under
      // its own reason instead of blocking until readiness_timeout.
      if (selector === "cursor_workspace_trust") {
        return { ok: false, reason: "cursor_workspace_untrusted" };
      }
      // Accepting Bypass Permissions mode is the user's call, and the warning
      // focuses "No, exit", so any key could also end the session. Send none.
      if (selector === "claude_bypass_permissions")
        return { ok: false, reason: "claude_bypass_permissions_consent_required" };
      // "Yes, I trust this folder" enables the folder's settings and hooks.
      // Accepting it is the user's decision, so send no key.
      if (selector === "claude_directory")
        return { ok: false, reason: "claude_directory_consent_required" };
      // Onboarding (theme, security notes) is the user's to finish. Send none.
      if (selector === "claude_onboarding")
        return { ok: false, reason: "claude_onboarding_required" };
      // A first-run dialog with its choices off screen: wait for them, and
      // type nothing into it meanwhile.
      if (selector === "claude_startup_dialog_unidentified") {
        await sleep(pollIntervalMs);
        continue;
      }
      const claudeDialog = selector === "claude_fullscreen_renderer";
      const providerSupportsSelector =
        selector === "codex_hooks"
          ? screen.provider === "codex"
          : claudeDialog
            ? screen.provider === "claude"
            : screen.provider === "codex" || screen.provider === "claude";
      if (!providerSupportsSelector)
        return { ok: false, reason: "selector_unsupported" };
      if (handledSelectors.has(selector))
        return { ok: false, reason: "selector_persistent" };
      if (claudeDialog) {
        // The renderer offer is answered with its second choice, "Not now".
        // It focuses its first choice. Claude Code 2.1.328 was measured to drop a Down sent
        // right after the trust dialog drew, so Down is resent while the first
        // choice stays focused, and Enter is sent only when the last capture
        // showed the second choice focused. An answered dialog above a live
        // input prompt gets no key: it would reach the prompt.
        const focus = claudeDialogFocus(captured, selector);
        if (focus === "stale")
          return { ok: false, reason: "selector_persistent" };
        if (focus !== "second") {
          if (
            focus === "first" &&
            Date.now() - claudeTrustDownSentAt >= CLAUDE_TRUST_DOWN_RESEND_MS
          ) {
            await screen.key("Down");
            claudeTrustDownSentAt = Date.now();
          }
          await sleep(pollIntervalMs);
          continue;
        }
      } else {
        await screen.type(selector === "directory" ? "1" : "3");
      }
      await screen.key("Enter");
      handledSelectors.add(selector);
      readAfterTrustAnswer = claudeDialog;
      await sleep(pollIntervalMs);
      continue;
    }
    if (paneHasActiveTask(captured, screen.provider))
      return { ok: false, reason: "pane_busy" };
    if (paneLooksReady(captured, screen.provider)) return { ok: true };
    await sleep(pollIntervalMs);
  }
  console.warn(
    `[tmux-session] waitForStartupScreen: ${screen.label} ` +
      `timed out after ${timeoutMs}ms; ${describeStartupReadyTimeout(process.env, timeoutMs)}`,
  );
  return { ok: false, reason: "readiness_timeout" };
}

type StartupSubmitBlockReason =
  | Extract<StartupPaneReadyResult, { ok: false }>["reason"]
  | "claude_startup_dialog_pending";

async function screenBlockReason(
  screen: StartupScreen,
  resumeChoice?: boolean,
): Promise<StartupSubmitBlockReason | undefined> {
  const read = await screen.read("startup-submit");
  if (!read.ok) return read.reason;
  if (!read.captured.trim()) return "capture_failed";
  // A resume offer is read only when the caller resumes a conversation (resumeChoice); otherwise a focused Resume is not an offer.
  // It blocks typing like a startup dialog: the startup wait answers it with one Enter on Resume, and sends no key to any other option.
  const startupDialog =
    screen.provider === "claude"
      ? detectClaudeStartupDialog(read.captured, { resumeChoice })
      : null;
  if (startupDialog === "claude_bypass_permissions")
    return "claude_bypass_permissions_consent_required";
  if (startupDialog === "claude_onboarding") return "claude_onboarding_required";
  if (startupDialog) return "claude_startup_dialog_pending";
  const selector = detectPaneTrustPromptKind(read.captured, screen.provider);
  if (selector === "codex_directory") return "codex_workspace_untrusted";
  if (selector === "codex_resume_picker") return "codex_resume_picker_active";
  if (selector === "cursor_workspace_trust")
    return "cursor_workspace_untrusted";
  if (selector === "claude_directory") return "claude_directory_consent_required";
  if (selector) return "selector_persistent";
  return undefined;
}

export async function deliverStartupInbox(
  context: StartupPaneContext,
  message: string,
  options: {
    attemptAlreadyFenced?: boolean;
    resumeChoice?: boolean;
    /** Wait for the pane's first prompt this long; default is the startup wait of OMC_TEAM_READY_TIMEOUT_MS. */
    readyTimeoutMs?: number;
  } = {},
): Promise<
  { ok: true; kind: "attempted_unconfirmed" } | { ok: false; reason: string }
> {
  if (message.length > STARTUP_COMMAND_MAX_LENGTH)
    return { ok: false, reason: "message_too_long" };
  if (startupOwnershipMismatch(context))
    return { ok: false, reason: "ownership_mismatch" };
  return typeStartupCommand(
    localStartupScreen(context, options.attemptAlreadyFenced ?? false),
    message,
    { resumeChoice: options.resumeChoice, readyTimeoutMs: options.readyTimeoutMs },
  );
}

/**
 * Types the startup command into a ready screen and submits it with Enter. The
 * command is typed once; Enter is sent at most twice.
 */
export async function typeStartupCommand(
  screen: StartupScreen,
  message: string,
  options: { resumeChoice?: boolean; readyTimeoutMs?: number } = {},
): Promise<
  { ok: true; kind: "attempted_unconfirmed" } | { ok: false; reason: string }
> {
  if (message.length > STARTUP_COMMAND_MAX_LENGTH)
    return { ok: false, reason: "message_too_long" };
  const readyTimeoutMs = options.readyTimeoutMs ?? resolveStartupReadyTimeoutMs(process.env);
  const ready = await waitForStartupScreen(screen, {
    timeoutMs: readyTimeoutMs,
    resumeChoice: options.resumeChoice,
  });
  if (!ready.ok) return { ok: false, reason: ready.reason };
  try {
    let preInputBlockReason = await screenBlockReason(screen, options.resumeChoice);
    // A first-run dialog can draw after the wait saw the input prompt. Nothing
    // is typed yet, so the wait handles it like any startup dialog, once.
    if (preInputBlockReason === "claude_startup_dialog_pending") {
      const answered = await waitForStartupScreen(screen, {
        timeoutMs: readyTimeoutMs,
        resumeChoice: options.resumeChoice,
      });
      if (!answered.ok) return { ok: false, reason: answered.reason };
      preInputBlockReason = await screenBlockReason(screen, options.resumeChoice);
    }
    if (preInputBlockReason === "claude_startup_dialog_pending")
      return { ok: false, reason: "selector_persistent" };
    if (preInputBlockReason) return { ok: false, reason: preInputBlockReason };
    await screen.type(message);
    await sleep(100);
    for (let submitIndex = 0; submitIndex < 2; submitIndex++) {
      const submitBlockReason = await screenBlockReason(screen, options.resumeChoice);
      // The trigger is typed: Enter would now answer the dialog, not submit it.
      if (submitBlockReason === "claude_startup_dialog_pending")
        return { ok: false, reason: "selector_persistent" };
      if (submitBlockReason) return { ok: false, reason: submitBlockReason };
      await screen.key("Enter");
      if (submitIndex === 0) await sleep(120);
    }
    return { ok: true, kind: "attempted_unconfirmed" };
  } catch (error) {
    logWorkerSpawnDiagnostic(
      `startup inbox attempt failed ${screen.label} error=${JSON.stringify(redactBoundedDiagnostic(error))}`,
    );
    return { ok: false, reason: "startup_send_failed" };
  }
}

/**
 * Outcome of a startup-inbox resubmit probe:
 * - `resubmitted` — the trigger was still visibly pending and Enter was re-sent.
 * - `pane_busy` — the owned pane shows an active task: the worker consumed the
 *   trigger and is working, so resubmitting would duplicate the inbox. Callers
 *   must keep waiting for startup evidence instead of tearing the launch down.
 * - `unavailable` — the pane cannot be re-submitted into (inactive attempt,
 *   exited provider, copy mode, capture failure, selector, or the trigger
 *   text is gone).
 */
export type StartupInboxResubmitOutcome =
  | "resubmitted"
  | "pane_busy"
  | "unavailable";

/**
 * Read-only observation of the pane after the startup trigger was delivered.
 * `busy` is the only state that can extend the evidence wait; all other
 * outcomes fail closed to the normal final recheck. This probe intentionally
 * never inspects or mutates the input buffer, so it cannot resubmit Enter.
 */
export type StartupPaneActivity = "busy" | "idle" | "dead" | "unknown";

export async function probeStartupPaneActivity(
  context: StartupPaneContext,
  options: { attemptAlreadyFenced?: boolean } = {},
): Promise<StartupPaneActivity> {
  if (!(await startupContextIsActive(context, options.attemptAlreadyFenced)))
    return "unknown";
  const providerProcess = await observeWorkerLaunchProvider(context.attempt);
  if (providerProcess === "dead") return "dead";

  const membership = await verifyTeamTargetOwnership({
    provider: context.ownership.provider,
    providerTarget: context.ownership.providerTarget,
    recipient: "worker",
    recipientRole: "worker",
    paneId: context.ownership.paneId,
    ...(context.ownership.provider === "tmux"
      ? { tmuxServerIdentity: context.ownership.tmuxServerIdentity }
      : {}),
  } as MailboxNotificationTarget);
  if (membership.kind !== "owned") return "unknown";

  const liveness = await getOwnedWorkerLiveness(context.ownership);
  if (liveness !== "alive") return liveness;

  const copyMode = await paneCopyModeObservation(
    context.ownership.paneId,
    context.ownership.tmuxServerIdentity,
  );
  if (copyMode === true && startupActivitySignal(context.provider) === "live_process")
    return providerProcess === "alive" ? "busy" : "unknown";
  if (copyMode !== false) return "unknown";

  const observation = await capturePaneObservation(context.ownership.paneId, {
    operation: "startup-activity-probe",
    ...(context.ownership.provider === "tmux"
      ? { tmuxServerIdentity: context.ownership.tmuxServerIdentity }
      : {}),
  });
  if (!observation.ok) return "unknown";
  if (detectPaneTrustPromptKind(observation.captured, context.provider))
    return "idle";
  if (startupActivitySignal(context.provider) === "live_process")
    return providerProcess === "alive" ? "busy" : "unknown";
  return paneHasActiveTask(observation.captured, context.provider)
    ? "busy"
    : "idle";
}

export async function retryStartupInboxSubmit(
  context: StartupPaneContext,
  message: string,
  options: { attemptAlreadyFenced?: boolean; resumeChoice?: boolean } = {},
): Promise<StartupInboxResubmitOutcome> {
  return resubmitStartupCommand(
    localStartupScreen(context, options.attemptAlreadyFenced ?? false),
    message,
    { resumeChoice: options.resumeChoice },
  );
}

/**
 * Presses Enter again when the typed startup command still sits unsent on the
 * screen. Never types text.
 */
export async function resubmitStartupCommand(
  screen: StartupScreen,
  message: string,
  options: { resumeChoice?: boolean } = {},
): Promise<StartupInboxResubmitOutcome> {
  const read = await screen.read("startup-submit-retry");
  if (!read.ok) return "unavailable";
  if (
    (screen.provider === "claude" &&
      detectClaudeStartupDialog(read.captured, { resumeChoice: options.resumeChoice })) ||
    detectPaneTrustPromptKind(read.captured, screen.provider)
  )
    return "unavailable";
  if (paneHasActiveTask(read.captured, screen.provider))
    return "pane_busy";
  if (!paneTailContainsLiteralLine(read.captured, message))
    return "unavailable";
  try {
    await screen.key("Enter");
    return "resubmitted";
  } catch {
    return "unavailable";
  }
}

export function shouldAttemptAdaptiveRetry(args: {
  paneBusy: boolean;
  latestCapture: string | null;
  message: string;
  paneInCopyMode: boolean;
  retriesAttempted: number;
}): boolean {
  if (process.env.OMC_TEAM_AUTO_INTERRUPT_RETRY === "0") return false;
  if (args.retriesAttempted >= 1) return false;
  if (args.paneInCopyMode) return false;
  if (!args.paneBusy) return false;
  if (typeof args.latestCapture !== "string") return false;
  if (!paneTailContainsLiteralLine(args.latestCapture, args.message))
    return false;
  if (paneHasActiveTask(args.latestCapture)) return false;
  if (!paneLooksReady(args.latestCapture)) return false;
  return true;
}

/**
 * Send a short trigger message to a worker via tmux send-keys.
 * Uses robust C-m double-press with delays to ensure the message is submitted.
 * Detects and auto-dismisses trust prompts. Handles busy panes with queue semantics.
 * Message must be < 200 chars.
 * Returns false on error (does not throw).
 */
export async function sendToWorker(
  _sessionName: string,
  paneId: string,
  message: string,
  tmuxServerIdentity?: TmuxServerIdentity,
): Promise<boolean> {
  if (message.length > 200) {
    console.warn(
      `[tmux-session] sendToWorker: message rejected (${message.length} chars exceeds 200 char limit)`,
    );
    return false;
  }
  if (
    !isCmuxSurfaceTarget(paneId) &&
    !isHerdrPaneId(paneId) &&
    !tmuxServerIdentity
  )
    return false;
  if (tmuxServerIdentity) {
    const result = await typeAndSubmitGuarded({
      paneId,
      text: message,
      identity: tmuxServerIdentity,
      lockWaitMs: PANE_LOCK_SHORT_WAIT_MS,
    });
    // A text that left the field with no sign of Enter counts as sent, as before: a retry could send it twice.
    return result.kind === "submitted" || textVanished(result);
  }
  try {
    const sendKey = async (key: string) => {
      await sendTeamPaneKey(paneId, key);
    };

    // Guard: copy-mode captures keys; skip injection entirely.
    if (await paneInCopyMode(paneId)) {
      return false;
    }

    // Check for trust prompt and auto-dismiss before sending our text
    const initialObservation = await capturePaneObservation(paneId, {
      operation: "worker-direct-send",
    });
    if (!initialObservation.ok || !initialObservation.captured.trim())
      return false;
    const initialCapture = initialObservation.captured;
    if (paneHasStartupBanner(initialCapture)) {
      return false;
    }
    const paneBusy = paneHasActiveTask(initialCapture);

    const trustPromptKind = detectPaneTrustPromptKind(initialCapture);
    if (trustPromptKind === "directory") {
      await sendKey("C-m");
      await sleep(120);
      await sendKey("C-m");
      await sleep(200);
    } else if (trustPromptKind === "codex_hooks") {
      // Codex CLI 0.133+ may block on a hook-trust menu. Do not choose
      // "Trust all" automatically; select the safe non-trusting continuation
      // so non-interactive team workers can bootstrap without widening trust.
      await sendKey("3");
      await sleep(120);
      await sendKey("C-m");
      await sleep(200);
    } else if (trustPromptKind) {
      // Every other kind is refused: Codex and Claude directory trust are the
      // user's decision, and cursor-agent has already exited behind its banner.
      return false;
    } else if (paneShowsChoiceDialog(initialCapture)) {
      // A choice dialog takes typed text as its focused answer; direct MCP
      // sends reach this path without the mailbox adapter's pre-check.
      return false;
    }

    // Send text in literal mode with -- separator
    if (isHerdrPaneId(paneId)) {
      await herdrSendPrompt(paneId, message);
      // Herdr pane run directly executes the command, so short-circuit
      // after submission; no need for additional submit/retry rounds.
      return true;
    } else if (isCmuxSurfaceTarget(paneId)) {
      await cmuxSendSurface(paneId, message);
    } else {
      return false;
    }

    // Allow input buffer to settle
    await sleep(150);

    const preSubmitObservation = await capturePaneObservation(paneId, {
      operation: "worker-direct-submit",
    });
    if (
      !preSubmitObservation.ok ||
      !preSubmitObservation.captured.trim() ||
      paneHasTrustPrompt(preSubmitObservation.captured)
    )
      return false;

    const sendSubmitKey = async (key: string): Promise<boolean> => {
      const observation = await capturePaneObservation(paneId, {
        operation: "worker-direct-submit-key",
      });
      if (
        !observation.ok ||
        !observation.captured.trim() ||
        paneHasTrustPrompt(observation.captured)
      )
        return false;
      await sendKey(key);
      return true;
    };

    // Submit: up to 6 rounds of C-m double-press.
    // For busy panes, first round uses Tab+C-m (queue semantics).
    const submitRounds = 6;
    for (let round = 0; round < submitRounds; round++) {
      await sleep(100);
      if (round === 0 && paneBusy) {
        if (!(await sendSubmitKey("Tab"))) return false;
        await sleep(80);
        if (!(await sendSubmitKey("C-m"))) return false;
      } else {
        if (!(await sendSubmitKey("C-m"))) return false;
        await sleep(200);
        if (!(await sendSubmitKey("C-m"))) return false;
      }
      await sleep(140);

      // Check if text is still visible in the pane — if not, it was submitted
      const checkObservation = await capturePaneObservation(paneId, {
        operation: "worker-direct-submit-check",
      });
      if (
        !checkObservation.ok ||
        !checkObservation.captured.trim() ||
        paneHasTrustPrompt(checkObservation.captured)
      )
        return false;
      if (!messageStillUnsent(checkObservation.captured, message))
        return true;

      await sleep(140);
    }

    // Safety gate: copy-mode can turn on while we retry; never send fallback control keys when active.
    if (await paneInCopyMode(paneId)) {
      return false;
    }

    // Adaptive fallback: for busy panes, retry once without interrupting active turns.
    const finalObservation = await capturePaneObservation(paneId, {
      operation: "worker-direct-final-submit",
    });
    if (
      !finalObservation.ok ||
      !finalObservation.captured.trim() ||
      paneHasTrustPrompt(finalObservation.captured)
    )
      return false;
    const finalCapture = finalObservation.captured;
    const paneModeBeforeAdaptiveRetry = await paneInCopyMode(paneId);
    if (
      shouldAttemptAdaptiveRetry({
        paneBusy,
        latestCapture: finalCapture,
        message,
        paneInCopyMode: paneModeBeforeAdaptiveRetry,
        retriesAttempted: 0,
      })
    ) {
      if (await paneInCopyMode(paneId)) {
        return false;
      }
      if (!(await sendSubmitKey("C-u"))) return false;
      await sleep(80);
      if (await paneInCopyMode(paneId)) {
        return false;
      }
      if (isCmuxSurfaceTarget(paneId)) {
        const retryInputObservation = await capturePaneObservation(paneId, {
          operation: "worker-direct-retry-input",
        });
        if (
          !retryInputObservation.ok ||
          !retryInputObservation.captured.trim() ||
          paneHasTrustPrompt(retryInputObservation.captured)
        )
          return false;
        await cmuxSendSurface(paneId, message);
      } else if (isHerdrPaneId(paneId)) {
        await herdrSendPrompt(paneId, message);
      } else {
        return false;
      }
      await sleep(120);
      for (let round = 0; round < 4; round++) {
        if (!(await sendSubmitKey("C-m"))) return false;
        await sleep(180);
        if (!(await sendSubmitKey("C-m"))) return false;
        await sleep(140);

        const retryObservation = await capturePaneObservation(paneId, {
          operation: "worker-direct-retry-check",
        });
        if (
          !retryObservation.ok ||
          !retryObservation.captured.trim() ||
          paneHasTrustPrompt(retryObservation.captured)
        )
          return false;
        if (!messageStillUnsent(retryObservation.captured, message))
          return true;
      }
    }

    // Before fallback control keys, re-check copy-mode to avoid mutating scrollback UI state.
    if (await paneInCopyMode(paneId)) {
      return false;
    }

    // Fail-closed: one final submit attempt, then report failure so
    // callers can surface startup dispatch problems explicitly.
    if (!(await sendSubmitKey("C-m"))) return false;
    await sleep(120);
    if (!(await sendSubmitKey("C-m"))) return false;
    await sleep(140);
    const finalCheckObservation = await capturePaneObservation(paneId, {
      operation: "worker-direct-final-check",
    });
    // Empty capture means tmux capture failed or returned indeterminate output.
    // Treat this as delivery failure to keep dispatch behavior fail-closed.
    if (
      !finalCheckObservation.ok ||
      !finalCheckObservation.captured.trim() ||
      paneHasTrustPrompt(finalCheckObservation.captured)
    ) {
      return false;
    }
    return !messageStillUnsent(finalCheckObservation.captured, message);
  } catch {
    return false;
  }
}

/**
 * Inject a status message into the leader Claude pane.
 * The message is typed into the leader's input, triggering a new conversation turn.
 * Prefixes with [OMC_TMUX_INJECT] marker to distinguish from user input.
 * Returns false on error (does not throw).
 */
export async function injectToLeaderPane(
  sessionName: string,
  leaderPaneId: string,
  message: string,
  tmuxServerIdentity?: TmuxServerIdentity,
): Promise<boolean> {
  const prefixed = `[OMC_TMUX_INJECT] ${message}`.slice(0, 200);

  // Herdr panes have no tmux server identity, and cmux surfaces use different transport.
  // Allow both to pass through to their respective injection handlers below.
  if (!isCmuxSurfaceTarget(leaderPaneId) && !isHerdrPaneId(leaderPaneId) && !tmuxServerIdentity) return false;
  if (tmuxServerIdentity) {
    const result = await typeAndSubmitGuarded({
      paneId: leaderPaneId,
      text: prefixed,
      identity: tmuxServerIdentity,
      lockWaitMs: PANE_LOCK_WAIT_MS,
      protectDraft: leaderDraftGuardEnabled(),
    });
    return result.kind === "submitted";
  }

  // A leader running a task (e.g. omc_run_team_wait shows "esc to interrupt")
  // is not interrupted to receive a message: no Ctrl+C is sent. sendToWorker
  // types the message into a busy cmux or herdr pane. A busy tmux pane is skipped.
  try {
    if (await paneInCopyMode(leaderPaneId)) {
      return false;
    }
    const captured = await capturePaneAsync(leaderPaneId);
    if (
      paneHasActiveTask(captured) &&
      !isCmuxSurfaceTarget(leaderPaneId) &&
      !isHerdrPaneId(leaderPaneId)
    ) {
      return false;
    }
  } catch {
    /* best-effort */
  }

  return sendToWorker(sessionName, leaderPaneId, prefixed);
}

/**
 * Check if a worker pane is still alive.
 * Uses pane ID for stable targeting (not pane index).
 */
export type WorkerPaneLiveness = "alive" | "dead" | "unknown";

function isTmuxPaneNotFoundError(error: unknown): boolean {
  const err = error as
    | { stderr?: unknown; stdout?: unknown; message?: unknown }
    | null
    | undefined;
  const text = [err?.stderr, err?.stdout, err?.message]
    .filter((part): part is string => typeof part === "string")
    .join("\n")
    .toLowerCase();
  return /can't find pane|can't find window|can't find session|no such pane|pane not found|unknown pane/.test(
    text,
  );
}

export async function getWorkerLiveness(
  paneId: string,
): Promise<WorkerPaneLiveness> {
  if (isHerdrPaneId(paneId)) {
    // Herdr's agent inventory lists live agents only, so a successfully
    // answered inventory that excludes the pane is provable death (unlike
    // cmux, which can never prove 'dead'). A failed inventory query (server
    // down, timeout, binary missing) is not evidence of exit: report
    // 'unknown' rather than sending a live worker into post-exit handling.
    try {
      return (await isHerdrWorkerAlive(paneId)) ? "alive" : "dead";
    } catch {
      return "unknown";
    }
  }
  if (isCmuxSurfaceTarget(paneId)) {
    try {
      await cmuxCaptureSurface(paneId);
      return "alive";
    } catch {
      return "unknown";
    }
  }
  if (!TMUX_MAILBOX_PANE_ID.test(paneId)) return "unknown";

  try {
    const result = await tmuxCmdAsync([
      "display-message",
      "-t",
      paneId,
      "-p",
      "#{pane_dead}",
    ]);
    // tmux emits one exact state value. Empty, multi-line, or otherwise
    // malformed output is not evidence that the pane is dead. Fall through
    // to the complete native-pane inventory for those outputs.
    const state = result.stdout.replace(/\r?\n$/, "");
    if (state === "0") return "alive";
    if (state === "1") return "dead";
    return getTmuxPaneLivenessFromInventory(paneId);
  } catch (error) {
    return isTmuxPaneNotFoundError(error) ? "dead" : "unknown";
  }
}

/**
 * Give a tmux server that is already shutting down a bounded opportunity to
 * publish its process death. The initial identity probe is the only tmux
 * query; when it is `unknown`, the short retry polls only process identity.
 * A matching process observation never promotes the result to `matching`, so
 * a foreign/replaced server remains fail-closed while an original process
 * death can still be observed after a detached server is killed.
 */
async function observeTmuxServerIdentityWithBoundedRecheck(
  identity: TmuxServerIdentity,
  dependencies: TmuxServerIdentityDependencies = {},
): Promise<TmuxServerIdentityObservation> {
  if (!isValidTmuxServerIdentity(identity)) return "unknown";
  const deps: Required<TmuxServerIdentityDependencies> = {
    ...defaultTmuxServerIdentityDependencies,
    ...dependencies,
  };
  // Keep the original dependency shape for the initial probe. In particular,
  // the Windows default path uses its single-process probe when callers did
  // not inject one; only the bounded follow-up uses the merged dependency.
  const initialState = await observeTmuxServerIdentity(identity, dependencies);
  if (initialState !== "unknown") return initialState;

  for (
    let attempt = 1;
    attempt < TMUX_LIVENESS_SERVER_RECHECK_ATTEMPTS;
    attempt += 1
  ) {
    await sleep(TMUX_LIVENESS_SERVER_RECHECK_DELAY_MS);
    let processState: ProcessIdentityObservation;
    try {
      processState = deps.processObservation({
        server_pid: identity.server_pid,
        process_started_at: identity.process_started_at,
      });
    } catch {
      return "unknown";
    }
    if (processState === "dead") return "dead";
  }
  return "unknown";
}

async function getWorkerLivenessAtTmuxIdentity(
  paneId: string,
  identity: TmuxServerIdentity,
  dependencies: TmuxServerIdentityDependencies = {},
): Promise<WorkerPaneLiveness> {
  if (
    !isValidTmuxServerIdentity(identity) ||
    !TMUX_MAILBOX_PANE_ID.test(paneId)
  )
    return "unknown";
  let result: { stdout: string; stderr: string } | undefined;
  let queryError: unknown;
  try {
    result = await tmuxCmdAsync(
      tmuxArgsForIdentity(identity, [
        "display-message",
        "-t",
        paneId,
        "-p",
        "#{pane_dead}",
      ]),
      { timeout: 2_000, stripTmux: true },
    );
  } catch (error) {
    queryError = error;
  }

  const afterState = await observeTmuxServerIdentityWithBoundedRecheck(
    identity,
    dependencies,
  );
  if (afterState === "dead") return "dead";
  if (afterState !== "matching") return "unknown";

  // A missing-pane response is meaningful only after the original server has
  // been revalidated. This covers tmux versions which return the diagnostic in
  // stderr instead of rejecting the command, while keeping foreign/replaced
  // servers fail-closed.
  if (queryError !== undefined) {
    return isTmuxPaneNotFoundError(queryError) ? "dead" : "unknown";
  }
  if (!result) return "unknown";
  if (result.stderr.trim()) {
    return isTmuxPaneNotFoundError(result) ? "dead" : "unknown";
  }
  const state = result.stdout.replace(/\r?\n$/, "");
  if (state === "0") return "alive";
  if (state === "1") return "dead";
  return getTmuxPaneLivenessFromInventory(paneId, identity, dependencies);
}

/**
 * Liveness bound to the original tmux server. A positively dead original
 * process means its panes are absent without querying a replacement server.
 */
export async function getOwnedWorkerLiveness(
  ownership: WorkerPaneOwnership,
  dependencies: TmuxServerIdentityDependencies = {},
): Promise<WorkerPaneLiveness> {
  // cmux/herdr ownership carries no tmux server identity; both dispatch by
  // pane id. Without the herdr arm, herdr ownership produced by the split
  // path fell through to the tmux identity guard below and always returned
  // 'unknown', so probeStartupPaneActivity could never see an active worker
  // and launch cleanup could never retire a proven-dead pane.
  // Each arm only accepts the id shape of its own provider: an ambient tmux
  // id under cmux, or a cmux id under herdr, must not reach another backend.
  if (ownership.provider === "cmux")
    return isCmuxSurfaceTarget(ownership.paneId)
      ? getWorkerLiveness(ownership.paneId)
      : "unknown";
  if (ownership.provider === "herdr")
    return isHerdrPaneId(ownership.paneId)
      ? getWorkerLiveness(ownership.paneId)
      : "unknown";
  if (!isValidTmuxServerIdentity(ownership.tmuxServerIdentity))
    return "unknown";
  const serverState = await observeTmuxServerIdentityWithBoundedRecheck(
    ownership.tmuxServerIdentity,
    dependencies,
  );
  if (serverState === "dead") return "dead";
  if (serverState !== "matching") return "unknown";
  return getWorkerLivenessAtTmuxIdentity(
    ownership.paneId,
    ownership.tmuxServerIdentity,
    dependencies,
  );
}

export async function isWorkerAlive(paneId: string): Promise<boolean> {
  return (await getWorkerLiveness(paneId)) === "alive";
}

interface TmuxSessionRecord {
  id: string;
  name: string;
}

interface TmuxWindowRecord {
  id: string;
  sessionId: string;
  sessionName: string;
  index: string;
}

interface TmuxPaneRecord {
  id: string;
  dead: "0" | "1";
}

/**
 * Split provider query output only when it contains at least one complete,
 * non-empty line. An empty response is deliberately unknown: it could mean
 * that the query failed before producing output.
 */
function parseTmuxQueryLines(output: string): string[] | null {
  if (!output) return null;
  const lines = output.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  if (!lines.length || lines.some((line) => line.length === 0)) return null;
  return lines;
}

function parseTmuxSessionRecords(output: string): TmuxSessionRecord[] | null {
  const lines = parseTmuxQueryLines(output);
  if (!lines) return null;

  const records: TmuxSessionRecord[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const line of lines) {
    const match = line.match(/^(\$\d+)\t([^\t\r\n]+)$/);
    if (!match) return null;
    const [, id, name] = match;
    if (!id || !name || ids.has(id) || names.has(name)) return null;
    ids.add(id);
    names.add(name);
    records.push({ id, name });
  }
  return records;
}

function parseTmuxPaneRecords(output: string): TmuxPaneRecord[] | null {
  const lines = parseTmuxQueryLines(output);
  if (!lines) return null;

  const records: TmuxPaneRecord[] = [];
  const ids = new Set<string>();
  for (const line of lines) {
    const match = line.match(/^(%\d+) ([01])$/);
    if (!match) return null;
    const [, id, dead] = match;
    if (!id || !dead || ids.has(id)) return null;
    ids.add(id);
    records.push({ id, dead: dead as "0" | "1" });
  }
  return records;
}

async function getTmuxPaneLivenessFromInventory(
  paneId: string,
  tmuxServerIdentity?: TmuxServerIdentity,
  dependencies: TmuxServerIdentityDependencies = {},
): Promise<WorkerPaneLiveness> {
  if (tmuxServerIdentity) {
    const beforeState = await observeTmuxServerIdentityWithBoundedRecheck(
      tmuxServerIdentity,
      dependencies,
    );
    if (beforeState === "dead") return "dead";
    if (beforeState !== "matching") return "unknown";
  }
  let result: { stdout: string; stderr: string } | undefined;
  let queryError: unknown;
  try {
    const args = ["list-panes", "-a", "-F", "#{pane_id} #{pane_dead}"];
    result = await tmuxCmdAsync(
      tmuxServerIdentity ? tmuxArgsForIdentity(tmuxServerIdentity, args) : args,
      tmuxServerIdentity ? { timeout: 2_000, stripTmux: true } : undefined,
    );
  } catch (error) {
    queryError = error;
  }
  if (tmuxServerIdentity) {
    const afterState = await observeTmuxServerIdentityWithBoundedRecheck(
      tmuxServerIdentity,
      dependencies,
    );
    if (afterState === "dead") return "dead";
    if (afterState !== "matching") return "unknown";
  }
  if (queryError !== undefined || !result || result.stderr.trim())
    return "unknown";
  const panes = parseTmuxPaneRecords(result.stdout);
  if (!panes) return "unknown";
  const matches = panes.filter((pane) => pane.id === paneId);
  if (matches.length > 1) return "unknown";
  const pane = matches[0];
  if (!pane) {
    // A valid, complete non-empty inventory proves the exact native pane is
    // absent. Never infer this from an empty or malformed response.
    return "dead";
  }
  return pane.dead === "0" ? "alive" : "dead";
}

function parseTmuxWindowRecords(output: string): TmuxWindowRecord[] | null {
  const lines = parseTmuxQueryLines(output);
  if (!lines) return null;

  const records: TmuxWindowRecord[] = [];
  const ids = new Set<string>();
  const targets = new Set<string>();
  for (const line of lines) {
    const match = line.match(/^(@\d+)\t(\$\d+)\t([^\t\r\n]+)\t(\d+)$/);
    if (!match) return null;
    const [, id, sessionId, sessionName, index] = match;
    const target = `${sessionName}:${index}`;
    if (
      !id ||
      !sessionId ||
      !sessionName ||
      !index ||
      ids.has(id) ||
      targets.has(target)
    ) {
      return null;
    }
    ids.add(id);
    targets.add(target);
    records.push({ id, sessionId, sessionName, index });
  }
  return records;
}

async function listTmuxSessionsForCleanup(
  tmuxServerIdentity?: TmuxServerIdentity,
): Promise<TmuxSessionRecord[] | null> {
  try {
    const args = ["list-sessions", "-F", "#{session_id}\t#{session_name}"];
    const result = await tmuxCmdAsync(
      tmuxServerIdentity ? tmuxArgsForIdentity(tmuxServerIdentity, args) : args,
      tmuxServerIdentity ? { timeout: 2_000, stripTmux: true } : undefined,
    );
    if (result.stderr.trim()) return null;
    return parseTmuxSessionRecords(result.stdout);
  } catch {
    return null;
  }
}

async function listTmuxWindowsForCleanup(
  tmuxServerIdentity?: TmuxServerIdentity,
): Promise<TmuxWindowRecord[] | null> {
  try {
    // Query every session rather than targeting the caller-provided name:
    // tmux target names accept unique prefixes, which could otherwise resolve
    // an unrelated similarly named session before we can validate ownership.
    const args = [
      "list-windows",
      "-a",
      "-F",
      "#{window_id}\t#{session_id}\t#{session_name}\t#{window_index}",
    ];
    const result = await tmuxCmdAsync(
      tmuxServerIdentity ? tmuxArgsForIdentity(tmuxServerIdentity, args) : args,
      tmuxServerIdentity ? { timeout: 2_000, stripTmux: true } : undefined,
    );
    if (result.stderr.trim()) return null;
    return parseTmuxWindowRecords(result.stdout);
  } catch {
    return null;
  }
}

function parseDedicatedWindowTarget(
  sessionName: string,
): { sessionName: string; windowIndex: string } | null {
  const separator = sessionName.indexOf(":");
  if (separator <= 0 || separator === sessionName.length - 1) return null;
  if (sessionName.indexOf(":", separator + 1) !== -1) return null;
  const targetSession = sessionName.slice(0, separator);
  const rawIndex = sessionName.slice(separator + 1);
  if (!/^\d+$/.test(rawIndex)) return null;
  const numericIndex = Number(rawIndex);
  if (!Number.isSafeInteger(numericIndex)) return null;
  return { sessionName: targetSession, windowIndex: String(numericIndex) };
}

/**
 * Normalize only the response form published for a detached session.  A
 * detached `new-session -P` record is represented as `session:<window_index>`
 * (the real first window, which follows the user's tmux base-index), while
 * session inventory stores the native session name without a window suffix.
 * Split/dedicated-window callers must not use this normalization.
 */
export function normalizeDetachedSessionTarget(
  sessionName: string,
): string | null {
  const detachedTarget = sessionName.includes(":")
    ? parseDedicatedWindowTarget(sessionName)
    : null;
  const sessionTarget = detachedTarget
    ? detachedTarget.sessionName
    : sessionName;
  return sessionTarget && /^[^\s:]+$/.test(sessionTarget)
    ? sessionTarget
    : null;
}

export type TeamSessionTargetPresence =
  | { kind: "owned" }
  | { kind: "absent" }
  | { kind: "present_unowned" }
  | { kind: "unknown" };

/**
 * Observe whether the recorded team session/window still belongs to this
 * incarnation. Absence is a positive cleanup proof; a still-present target
 * without the recorded leader pane is not.
 */
export async function observeTeamSessionTargetPresence(args: {
  sessionName: string;
  sessionMode: Exclude<TeamSessionMode, "split-pane">;
  leaderPaneId: string;
  tmuxServerIdentity?: TmuxServerIdentity;
}): Promise<TeamSessionTargetPresence> {
  const provider = providerForTeamTarget(args.sessionName);
  if (provider === "tmux") {
    if (!isValidTmuxServerIdentity(args.tmuxServerIdentity))
      return { kind: "unknown" };
    const serverState = await observeTmuxServerIdentity(
      args.tmuxServerIdentity,
    );
    if (serverState === "dead") return { kind: "absent" };
    if (serverState !== "matching") return { kind: "unknown" };
  }

  const ownership = await verifyTeamTargetOwnership({
    provider,
    providerTarget: args.sessionName,
    recipient: "leader-fixed",
    recipientRole: "leader",
    paneId: args.leaderPaneId,
    ...(provider === "tmux"
      ? { tmuxServerIdentity: args.tmuxServerIdentity }
      : {}),
  } as MailboxNotificationTarget);
  if (ownership.kind === "owned") return { kind: "owned" };
  if (
    provider !== "tmux" ||
    !isValidTmuxServerIdentity(args.tmuxServerIdentity)
  ) {
    return { kind: "unknown" };
  }

  if (args.sessionMode === "dedicated-window") {
    const target = parseDedicatedWindowTarget(args.sessionName);
    if (!target) return { kind: "unknown" };
    const windows = await listTmuxWindowsForCleanup(args.tmuxServerIdentity);
    if (!windows) return { kind: "unknown" };
    const matches = windows.filter(
      (window) =>
        window.sessionName === target.sessionName &&
        window.index === target.windowIndex,
    );
    if (matches.length > 1) return { kind: "unknown" };
    // Renumbering or moving a window changes its index while the leader pane lives on, so an empty index proves
    // nothing: the recorded leader pane decides.
    if (matches.length === 0) {
      const leader = await getTmuxPaneLivenessFromInventory(
        args.leaderPaneId,
        args.tmuxServerIdentity,
      );
      if (leader === "unknown") return { kind: "unknown" };
      return leader === "alive" ? { kind: "present_unowned" } : { kind: "absent" };
    }
    return { kind: "present_unowned" };
  }

  const sessionTarget = normalizeDetachedSessionTarget(args.sessionName);
  if (!sessionTarget) return { kind: "unknown" };
  const sessions = await listTmuxSessionsForCleanup(args.tmuxServerIdentity);
  if (!sessions) return { kind: "unknown" };
  const matches = sessions.filter((session) => session.name === sessionTarget);
  if (matches.length > 1) return { kind: "unknown" };
  return matches.length === 0
    ? { kind: "absent" }
    : { kind: "present_unowned" };
}

/**
 * Kill the team tmux session or just the worker panes, depending on how the
 * team was created.
 *
 * - split-pane: kill only worker panes; preserve the leader pane and user window.
 * - dedicated-window: kill the owned tmux window.
 * - detached-session: kill the fully owned tmux session.
 */
export async function killTeamSession(
  sessionName: string,
  workerPaneIds?: string[],
  leaderPaneId?: string,
  options: {
    sessionMode?: TeamSessionMode;
    tmuxServerIdentity?: TmuxServerIdentity;
    /** True only when this run created the dedicated window itself. */
    windowCreatedByCaller?: boolean;
    /** Native `#{window_id}` recorded when this run created the window. */
    createdWindowId?: string;
  } = {},
): Promise<boolean> {
  const sessionMode =
    options.sessionMode ??
    (sessionName.includes(":") ? "split-pane" : "detached-session");
  const provider = providerForTeamTarget(sessionName);
  const identity = options.tmuxServerIdentity;

  if (provider === "tmux") {
    if (!isValidTmuxServerIdentity(identity)) return false;
    const serverState = await observeTmuxServerIdentity(identity);
    // Positive death of the original server proves all resources from that
    // incarnation absent; never query the replacement server by name.
    if (serverState === "dead") return true;
    if (serverState !== "matching") return false;
  }

  if (sessionMode === "split-pane") {
    // Missing/empty pane evidence is NOT successful cleanup — callers must
    // supply validated pane identities or treat cleanup as incomplete.
    if (!workerPaneIds?.length) return false;
    let cleaned = true;
    for (const id of workerPaneIds) {
      if (id === leaderPaneId) continue;
      try {
        if (provider === "tmux" && !TMUX_MAILBOX_PANE_ID.test(id)) {
          cleaned = false;
          continue;
        }
        const membership = await verifyTeamTargetOwnership({
          provider,
          providerTarget: sessionName,
          recipient: "worker",
          recipientRole: "worker",
          paneId: id,
          ...(provider === "tmux" ? { tmuxServerIdentity: identity } : {}),
        } as MailboxNotificationTarget);
        if (membership.kind !== "owned") {
          // For Herdr, "foreign" means the pane is not in the workspace,
          // which is the desired state (already closed or never allocated).
          // This is idempotent: retrying cleanup after a partial failure should
          // not treat previously-closed panes as errors.
          if (provider === "herdr" && membership.kind === "foreign") {
            continue;
          }
          cleaned = false;
          continue;
        }
        if (provider === "herdr") await herdrClosePane(id);
        else if (provider === "cmux") await cmuxCloseSurface(id);
        // (the herdr workspace itself is closed by the caller after panes)
        else {
          const result = await runGuardedNativeTmuxCommand(
            identity!,
            tmuxCommandString(["kill-pane", "-t", id]),
            id,
          );
          if (result.outcome !== "executed") {
            const state = await observeTmuxServerIdentity(identity!);
            if (state !== "dead") cleaned = false;
          }
        }
      } catch {
        cleaned = false;
      }
    }
    if (cleaned && provider === "herdr") {
      // Panes are gone; close the team workspace itself so the Herdr sidebar
      // does not keep an empty omc-team entry.
      try {
        await herdrCloseWorkspace(
          herdrWorkspaceIdFromSessionTarget(sessionName),
        );
      } catch {
        return false;
      }
    }
    return cleaned;
  }

  if (sessionMode === "dedicated-window") {
    const target = parseDedicatedWindowTarget(sessionName);
    if (!target) return false;

    const windows = await listTmuxWindowsForCleanup(identity);
    if (!windows) return false;
    const matches = windows.filter(
      (window) =>
        window.sessionName === target.sessionName &&
        window.index === target.windowIndex,
    );
    if (matches.length > 1) return false;
    const window = matches[0];
    if (!window) {
      // A valid, non-empty inventory proves that the exact target is absent.
      return true;
    }

    // Matching session and index is not ownership. A window this run created
    // is owned by its recorded native window id: an index reused by another
    // window has a different id and is left alone. Without that id, the window
    // must still hold one of this team's recorded panes before it is killed.
    if (options.windowCreatedByCaller && options.createdWindowId) {
      if (window.id !== options.createdWindowId) return false;
    } else {
      const recordedPaneIds = [leaderPaneId, ...(workerPaneIds ?? [])].filter(
        (paneId): paneId is string => Boolean(paneId),
      );
      let ownedWindow = false;
      for (const paneId of recordedPaneIds) {
        const membership = await verifyTeamTargetOwnership({
          provider: "tmux",
          providerTarget: sessionName,
          recipient: "worker",
          recipientRole: "worker",
          paneId,
          tmuxServerIdentity: identity,
        } as MailboxNotificationTarget);
        if (membership.kind === "owned") {
          ownedWindow = true;
          break;
        }
      }
      if (!ownedWindow) return false;
    }

    const result = await runGuardedNativeTmuxCommand(
      identity!,
      tmuxCommandString(["kill-window", "-t", window.id]),
      window.id,
    );
    if (result.outcome === "executed") return true;
    // A failed guard may race with original-server death; only that positive
    // process evidence authorizes treating the old window as absent.
    return (await observeTmuxServerIdentity(identity!)) === "dead";
  }

  // Detached creation publishes `session:<window_index>` because the creating
  // response includes its window resource. Normalize that validated window form
  // to the native session target before inventory resolution; never strip an
  // arbitrary suffix or fall back to a name lookup on another server.
  const sessionTarget = normalizeDetachedSessionTarget(sessionName);
  if (!sessionTarget) return false;
  const ambientTmux = process.env.TMUX;
  if (
    process.env.OMC_TEAM_ALLOW_KILL_CURRENT_SESSION !== "1" &&
    ambientTmux
  ) {
    // Only a caller attached to this same server can be inside the session.
    // The caller's own pane names its session; an untargeted query names the
    // server's most recently used session, which is not the caller's.
    if (ambientTmux.split(",")[0] === identity!.socket_path) {
      const callerPane = (process.env.TMUX_PANE ?? "").trim();
      if (!/^%\d+$/.test(callerPane)) return false;
      try {
        const current = await tmuxCmdAsync(
          tmuxArgsForIdentity(identity!, [
            "display-message",
            "-p",
            "-t",
            callerPane,
            "#S",
          ]),
          { timeout: 2_000 },
        );
        const currentLines = parseTmuxQueryLines(current.stdout);
        if (!currentLines || currentLines.length !== 1) return false;
        const currentSessionName = currentLines[0];
        if (currentSessionName === sessionTarget) return false;
      } catch {
        return false;
      }
    }
  }

  const sessions = await listTmuxSessionsForCleanup(identity);
  if (!sessions) return false;
  const matches = sessions.filter((session) => session.name === sessionTarget);
  if (matches.length > 1) return false;
  const session = matches[0];
  if (!session) {
    // A valid, non-empty inventory proves that the exact target is absent.
    return true;
  }

  const result = await runGuardedNativeTmuxCommand(
    identity!,
    tmuxCommandString(["kill-session", "-t", session.id]),
    session.id,
  );
  if (result.outcome === "executed") return true;
  return (await observeTmuxServerIdentity(identity!)) === "dead";
}
