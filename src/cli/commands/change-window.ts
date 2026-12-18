// @ts-expect-error the change window core is a standalone hook-safe JavaScript module
import { installChangeWindow, normalizeConfig, parseWindowSpec, readConfig, repoRoot, uninstallChangeWindow, verifyChangeWindow } from "../../../scripts/lib/change-window.mjs";

export interface ChangeWindowConfig {
  tz: string;
  windows: Array<{ days: string[]; from: string; to: string }>;
  mode: "hooks" | "strict";
}

type Out = (line: string) => void;

function failure(out: Out, command: string, error: unknown): number {
  out(`omc change-window ${command}: ${error instanceof Error ? error.message : String(error)}`);
  return 1;
}

export interface ChangeWindowInstallOptions {
  cwd: string;
  windows?: string[];
  tz?: string;
  mode?: string;
  out?: Out;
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
    return 0;
  } catch (error) {
    return failure(out, "install", error);
  }
}

export interface ChangeWindowCommonOptions {
  cwd: string;
  out?: Out;
}

export function changeWindowUninstall({ cwd, out = console.log }: ChangeWindowCommonOptions): number {
  try {
    const removed = uninstallChangeWindow(repoRoot(cwd));
    out(removed ? "change window uninstalled; the previous git hook settings are restored" : "change window is not installed");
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
