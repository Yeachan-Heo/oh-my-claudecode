// Entry of the refresh child bundle (bridge/repo-map-refresh.cjs, built by scripts/build-repo-map-refresh.mjs). The
// SessionStart hook starts it detached with the folder and the refresh lock as arguments. It maps the folder with the
// repo_map tool, which writes the cache the next session reads. The lock is removed when the process exits, however it ends.
import { unlinkSync } from "node:fs";
import { hardenWindowsExeSearch } from "../utils/windows-search.js";

hardenWindowsExeSearch();

// The refresh child stops itself after this long. The tool's first pass is capped at 20 s, so this is a hard limit only.
const REFRESH_TIMEOUT_MS = 2 * 60_000;

const [directory = "", lock = ""] = process.argv.slice(2);

process.on("exit", () => {
  try {
    unlinkSync(lock);
  } catch {
    // Already gone.
  }
});

const stop = setTimeout(() => process.exit(0), REFRESH_TIMEOUT_MS);
stop.unref();

// The tool module loads inside the promise chain: a missing @ast-grep/napi ends the run as a failed import, not a crash.
import("./repo-map-tools.js")
  .then(({ repoMapTool }) => repoMapTool.handler({ path: directory }))
  .catch(() => {})
  .finally(() => clearTimeout(stop));
