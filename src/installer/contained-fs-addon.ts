import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CONTAINED_FS_REPAIR_COMMAND } from "../graph/runtime/native-contained-fs.js";

/**
 * A plugin installed from git has no contained-fs addon on macOS: native/*.node is git-ignored and the marketplace copy
 * carries none. Setup runs the package's postinstall script, the one npm runs, to build it. A failure is reported and never
 * thrown, so setup goes on.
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
  const result = spawnSync(process.execPath, [join(packageRoot, "scripts", "postinstall-contained-fs.mjs")], {
    stdio: "inherit",
    timeout: 180_000,
  });
  if (result.error || result.status !== 0) {
    const reason = result.error?.message ?? `exit ${result.status}`;
    log(`contained-fs addon: the build script did not finish (${reason}). Run ${CONTAINED_FS_REPAIR_COMMAND} from ${packageRoot}.`);
  }
}
