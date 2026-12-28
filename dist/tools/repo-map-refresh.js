// The background refresh child of SessionStart (bridge/repo-map-refresh.cjs). The hook starts it with the folder and the refresh
// lock as arguments. It maps the folder with the repo_map tool, which writes the cache the next session reads. The lock is
// removed when the process exits, however it ends, but only while it names this process: the hook writes the child's pid into it.
import { readFileSync, unlinkSync } from "node:fs";
import { refreshableFolder } from "../../scripts/lib/repo-map-start.mjs";
import { hardenWindowsExeSearch } from "../utils/windows-search.js";
hardenWindowsExeSearch();
// The refresh child stops itself after this long. The listing is bounded inside refreshRepoMap, the first pass by its own limit.
const REFRESH_TIMEOUT_MS = 2 * 60_000;
const [directory = "", lock = ""] = process.argv.slice(2);
process.on("exit", () => {
    try {
        if (readFileSync(lock, "utf-8").trim() === String(process.pid))
            unlinkSync(lock);
    }
    catch {
        // Already gone, or the lock now belongs to a newer child.
    }
});
// The home folder, a filesystem root and a folder outside a git repository are not mapped in the background.
if (!refreshableFolder(directory))
    process.exit(0);
const stop = setTimeout(() => process.exit(0), REFRESH_TIMEOUT_MS);
stop.unref();
// The tool module loads inside the promise chain: a missing @ast-grep/napi ends the run as a failed import, not a crash.
import("./repo-map-tools.js")
    .then(({ refreshRepoMap }) => refreshRepoMap(directory))
    .catch(() => { })
    .finally(() => clearTimeout(stop));
