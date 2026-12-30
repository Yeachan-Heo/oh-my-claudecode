import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { containedFsRepairCommand } from "../graph/runtime/native-contained-fs.js";

/**
 * A plugin installed from git has no contained-fs addon on macOS: native/*.node is git-ignored and the marketplace copy
 * carries none. Setup runs the package's postinstall script with --repair, which builds the addon even in a checkout that
 * has .git. The addon is checked again after the run. A failure is reported and never thrown, so setup goes on.
 * `omc team` calls this before it starts a tmux-backed team, so the addon is built there too.
 */
export function ensureContainedFsAddon(
  packageRoot: string,
  log: (message: string) => void,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): void {
  if (platform !== "darwin") return;
  const addon = join(packageRoot, "native", `contained-fs-${platform}-${arch}.node`);
  if (existsSync(addon)) return;
  const script = join(packageRoot, "scripts", "postinstall-contained-fs.mjs");
  const result = spawnSync(process.execPath, [script, "--repair"], {
    stdio: "inherit",
    timeout: 180_000,
  });
  if (existsSync(addon)) return;
  // The postinstall script exits 0 even when the build fails, so a 0 status means the addon was not produced.
  const reason = result.error?.message ?? (result.status === 0 ? "the build did not produce the addon" : `exit ${result.status}`);
  log(`contained-fs addon was not built (${reason}). Run \`${containedFsRepairCommand()}\` to retry.`);
}
