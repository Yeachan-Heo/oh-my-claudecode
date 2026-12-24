// @ts-expect-error the change window core is a standalone hook-safe JavaScript module
import { changeWindowNow, formatInstant, installChangeWindow, normalizeConfig, parseWindowSpec, readConfig, readLedger, reconcileLedger, recordCurrentChange, repoRoot, resolveChange, uninstallChangeWindow, verifyChangeWindow, windowStatus } from "../../../scripts/lib/change-window.mjs";

export interface ChangeWindowConfig {
  tz: string;
  windows: Array<{ days: string[]; from: string; to: string }>;
  mode: "hooks" | "strict";
}

export interface ChangeWindowEntry {
  change_id: string;
  kind: "commit" | "push";
  branch: string | null;
  state: "pending" | "landed" | "dropped";
  at: string;
}

type Out = (line: string) => void;

function failure(out: Out, command: string, error: unknown): number {
  out(`omc change-window ${command}: ${error instanceof Error ? error.message : String(error)}`);
  return 1;
}

export interface ChangeWindowCommonOptions {
  cwd: string;
  out?: Out;
}

export interface ChangeWindowInstallOptions extends ChangeWindowCommonOptions {
  windows?: string[];
  tz?: string;
  mode?: string;
}

/**
 * Installs the window: with --window the config is written from the given blocked periods and timezone, without it the
 * config already in the repository is used (--mode may change its mode). Exit code 0 only when the hooks are installed.
 */
export function changeWindowInstall({ cwd, windows = [], tz, mode, out = console.log }: ChangeWindowInstallOptions): number {
  try {
    const root = repoRoot(cwd) as string;
    let config: ChangeWindowConfig;
    if (windows.length > 0) {
      config = normalizeConfig({ tz, mode: mode ?? "hooks", windows: windows.map((spec) => parseWindowSpec(spec)) });
    } else {
      const existing = readConfig(root) as ChangeWindowConfig | null;
      if (existing === null) throw new Error("no change window is configured; pass --window and --tz");
      config = normalizeConfig({ ...existing, mode: mode ?? existing.mode }) as ChangeWindowConfig;
    }
    installChangeWindow(root, config);
    out(`change window installed in ${config.mode} mode (${config.tz}); commits and pushes are blocked in its windows`);
    // The blocks apply whatever the switch says; only the SessionStart notice needs OMC_CHANGE_WINDOW=1.
    if (process.env.OMC_CHANGE_WINDOW !== "1") out("The SessionStart notice is shown only with OMC_CHANGE_WINDOW=1; the blocks apply either way.");
    return 0;
  } catch (error) {
    return failure(out, "install", error);
  }
}

export function changeWindowUninstall({ cwd, out = console.log }: ChangeWindowCommonOptions): number {
  try {
    const { installed, remaining, unreadable, left, restored } = uninstallChangeWindow(repoRoot(cwd)) as {
      installed: boolean;
      remaining: string[];
      unreadable: string[];
      left: string[];
      restored: boolean;
    };
    if (remaining.length > 0) {
      const here = installed ? "uninstalled in this worktree" : "not installed in this worktree";
      out(`change window ${here}; it stays installed in ${remaining.join(", ")}, which keeps this worktree under its schedule`);
      if (unreadable.length > 0) {
        out(`git cannot read those worktrees; to release them, delete their config files: ${unreadable.join(", ")}; then run omc change-window uninstall again`);
      }
      return 0;
    }
    if (left.length > 0) {
      out(`change window uninstalled; ${left.join(" and ")} was changed after the install and is not restored`);
      return 0;
    }
    // A copy that was never installed still holds the wiring of its original: it is removed here, so the settings are restored.
    out(installed || restored ? "change window uninstalled; the previous git hook settings are restored" : "change window is not installed");
    return 0;
  } catch (error) {
    return failure(out, "uninstall", error);
  }
}

/** Checks the installed wrappers, core.hooksPath, the config and the locator. Exit code 0 only when nothing is wrong. */
export function changeWindowVerify({ cwd, out = console.log }: ChangeWindowCommonOptions): number {
  try {
    const problems = verifyChangeWindow(repoRoot(cwd)) as string[];
    if (problems.length === 0) {
      out("change window: ok");
      return 0;
    }
    for (const problem of problems) out(`change window: ${problem}`);
    return 1;
  } catch (error) {
    return failure(out, "verify", error);
  }
}

/** Prints the window state: the schedule, whether it blocks now, and the number of pending changes. */
export function changeWindowStatus({ cwd, out = console.log }: ChangeWindowCommonOptions): number {
  try {
    const status = windowStatus(repoRoot(cwd), changeWindowNow(repoRoot(cwd))) as {
      installed: boolean;
      config: ChangeWindowConfig | null;
      blocked: boolean;
      nextEligibleAt: number | null;
      pending: number;
    };
    if (status.config === null) {
      out("change window: not configured");
      return 0;
    }
    const { config } = status;
    out(`change window: ${status.installed ? "installed" : "not installed"}, ${config.mode} mode, timezone ${config.tz}`);
    for (const window of config.windows) out(`  blocked ${window.days.join(",")} ${window.from}-${window.to}`);
    if (status.blocked) {
      const until = status.nextEligibleAt === null ? "no end date" : formatInstant(status.nextEligibleAt);
      out(`window: blocked until ${until}`);
    } else {
      out("window: open");
    }
    out(`pending changes: ${status.pending}`);
    return 0;
  } catch (error) {
    return failure(out, "status", error);
  }
}

export interface ChangeWindowListOptions extends ChangeWindowCommonOptions {
  state?: string;
}

/** Lists the ledger entries, optionally only those in one state. */
export function changeWindowList({ cwd, state = "all", out = console.log }: ChangeWindowListOptions): number {
  try {
    const entries = readLedger(repoRoot(cwd)) as ChangeWindowEntry[];
    const shown = entries.filter((entry) => state === "all" || entry.state === state);
    for (const entry of shown) {
      out(`${entry.change_id} ${entry.state} ${entry.kind} ${entry.branch ?? "detached"} ${entry.at}`);
    }
    if (shown.length === 0) out("no changes");
    return 0;
  } catch (error) {
    return failure(out, "list", error);
  }
}

/** Records the current commit as a pending change, as a blocked commit does. */
export function changeWindowRecord({ cwd, out = console.log }: ChangeWindowCommonOptions): number {
  try {
    const entry = recordCurrentChange(repoRoot(cwd), changeWindowNow(repoRoot(cwd))) as ChangeWindowEntry;
    out(`change ${entry.change_id} recorded (${entry.state})`);
    return 0;
  } catch (error) {
    return failure(out, "record", error);
  }
}

/** Marks pending changes landed when a local branch holds their index tree. */
export function changeWindowReconcile({ cwd, out = console.log }: ChangeWindowCommonOptions): number {
  try {
    const result = reconcileLedger(repoRoot(cwd), changeWindowNow(repoRoot(cwd))) as { landed: number; pending: number };
    out(`reconciled: ${result.landed} landed, ${result.pending} pending`);
    return 0;
  } catch (error) {
    return failure(out, "reconcile", error);
  }
}

export interface ChangeWindowResolveOptions extends ChangeWindowCommonOptions {
  id: string;
  as: string;
}

/** Closes one pending change as `landed` or `dropped`. */
export function changeWindowResolve({ cwd, id, as, out = console.log }: ChangeWindowResolveOptions): number {
  try {
    if (as !== "landed" && as !== "dropped") throw new Error("--as must be landed or dropped");
    const entry = resolveChange(repoRoot(cwd), id, as, changeWindowNow(repoRoot(cwd))) as ChangeWindowEntry;
    out(`change ${entry.change_id} is ${entry.state}`);
    return 0;
  } catch (error) {
    return failure(out, "resolve", error);
  }
}
