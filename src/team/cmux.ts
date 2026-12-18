// src/team/cmux.ts

/**
 * cmux surface transport: send text, send one key, and read the screen of a surface.
 *
 * Shared by the team pane layer (src/team/tmux-session.ts) and the Stream Deck reply path (src/cli/commands/deck.ts).
 * The cmux CLI has two dialects. A dialect failure falls back to the other one; any other failure is reported as it is.
 * A workspace id is passed as --workspace when it is given; a caller without one keeps the argv of the team pane layer.
 */

import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

export async function cmuxExecAsync(
  args: string[],
  timeoutMs?: number,
): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync("cmux", args, {
    encoding: "utf-8",
    ...(timeoutMs !== undefined ? { timeout: timeoutMs, killSignal: "SIGKILL" as const } : {}),
  });
  return {
    stdout:
      typeof result.stdout === "string"
        ? result.stdout
        : String(result.stdout ?? ""),
    stderr:
      typeof result.stderr === "string"
        ? result.stderr
        : String(result.stderr ?? ""),
  };
}

function getCmuxErrorText(error: unknown): string {
  if (error instanceof Error) {
    const stderr =
      typeof (error as { stderr?: unknown }).stderr === "string"
        ? (error as { stderr?: string }).stderr
        : "";
    return `${error.message}\n${stderr}`.trim();
  }
  return String(error);
}

function isCmuxDialectFailure(error: unknown): boolean {
  const text = getCmuxErrorText(error);
  return /(?:unknown|unrecognized|invalid|unsupported) (?:command|subcommand|option)|no such (?:command|subcommand)|Found argument .*--surface.*wasn't expected|unexpected argument|unexpected option/i.test(
    text,
  );
}

function redactCmuxFailureMessage(
  error: unknown,
  argLists: string[][],
): string {
  let message = getCmuxErrorText(error);
  const commandNames = new Set(argLists.map((args) => args[0]).filter(Boolean));
  const sensitiveArgs = [
    ...new Set(
      argLists
        .flatMap((args) => args)
        .flatMap((arg) => {
          if (!arg || commandNames.has(arg)) return [];
          const fragments = arg.match(/[A-Za-z0-9_./:@=-]{4,}/g) ?? [];
          return [arg, ...fragments];
        }),
    ),
  ].sort((a, b) => b.length - a.length);

  for (const arg of sensitiveArgs) {
    message = message.split(arg).join("[redacted]");
  }

  return message;
}

export async function cmuxExecPrimaryWithLegacyFallback(
  primaryArgs: string[],
  legacyArgs: string[],
  timeoutMs?: number,
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await cmuxExecAsync(primaryArgs, timeoutMs);
  } catch (primaryError) {
    if (!isCmuxDialectFailure(primaryError)) {
      const primaryMessage = redactCmuxFailureMessage(primaryError, [
        primaryArgs,
      ]);
      const error = new Error(
        `cmux command failed for current form: current=${primaryArgs[0] ?? "<unknown>"} (${primaryMessage})`,
      );
      (error as { cause?: unknown }).cause = primaryError;
      throw error;
    }

    try {
      return await cmuxExecAsync(legacyArgs, timeoutMs);
    } catch (legacyError) {
      const primaryMessage = redactCmuxFailureMessage(primaryError, [
        primaryArgs,
        legacyArgs,
      ]);
      const legacyMessage = redactCmuxFailureMessage(legacyError, [
        primaryArgs,
        legacyArgs,
      ]);
      throw new Error(
        `cmux command failed for both current and legacy forms: current=${primaryArgs[0] ?? "<unknown>"} (${primaryMessage}); ` +
          `legacy=${legacyArgs[0] ?? "<unknown>"} (${legacyMessage})`,
      );
    }
  }
}

/** The --workspace pair of a call; empty when the caller knows no workspace. */
function workspaceArgs(workspaceId?: string): string[] {
  return workspaceId ? ["--workspace", workspaceId] : [];
}

export async function cmuxSendSurface(
  surfaceId: string,
  text: string,
  workspaceId?: string,
): Promise<void> {
  // cmux releases expose either the dedicated command or the --surface form.
  // Probe the CLI's actual behavior and fall back only on a dialect error;
  // do not pin command syntax to a version string.
  await cmuxExecPrimaryWithLegacyFallback(
    ["send-surface", "--surface", surfaceId, ...workspaceArgs(workspaceId), text],
    ["send", "--surface", surfaceId, ...workspaceArgs(workspaceId), text],
  );
}

export function normalizeCmuxKey(key: string): string {
  const normalized = key.trim();
  const lower = normalized.toLowerCase();
  const controlKey = normalized.match(/^[Cc]-([A-Za-z])$/);
  if (controlKey?.[1]) {
    const character = controlKey[1].toLowerCase();
    return character === "m" ? "enter" : `ctrl+${character}`;
  }
  switch (lower) {
    case "enter":
    case "return":
    case "tab":
    case "shift+tab":
    case "escape":
    case "esc":
    case "backspace":
    case "delete":
    case "up":
    case "down":
    case "left":
    case "right":
      return lower === "return" ? "enter" : lower === "esc" ? "escape" : lower;
    default:
      return normalized;
  }
}

export async function cmuxSendSurfaceKey(
  surfaceId: string,
  key: string,
  workspaceId?: string,
): Promise<void> {
  // See cmuxSendSurface(): older and newer cmux releases use different
  // surface-targeting commands. Normalize tmux-style control keys for both.
  const normalizedKey = normalizeCmuxKey(key);
  await cmuxExecPrimaryWithLegacyFallback(
    ["send-key-surface", "--surface", surfaceId, ...workspaceArgs(workspaceId), normalizedKey],
    ["send-key", "--surface", surfaceId, ...workspaceArgs(workspaceId), normalizedKey],
  );
}

export async function cmuxCaptureSurface(
  surfaceId: string,
  workspaceId?: string,
): Promise<string> {
  // A capture is a read: a hung `cmux read-screen` is killed rather than left running behind a caller that stopped waiting.
  const result = await cmuxExecPrimaryWithLegacyFallback(
    ["read-screen", "--surface", surfaceId, ...workspaceArgs(workspaceId)],
    ["capture-pane", "--surface", surfaceId, ...workspaceArgs(workspaceId), "--scrollback"],
    5_000,
  );
  return result.stdout;
}
