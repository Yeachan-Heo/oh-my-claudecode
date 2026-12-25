/**
 * `omc tmp` — inspect and clean the temp files tracked under OMC_TEMP_CLEANUP (scripts/lib/temp-tracker.mjs).
 */
import { join } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { forgetTempPath, listTempTracked, sweepTempCleanup } from '../../../scripts/lib/temp-tracker.mjs';
function formatPaths(paths) {
    return paths.map((path) => `  ${path}`).join('\n');
}
/** Runs one `omc tmp` action against the tracked state of the project at `cwd` and returns the text to print. */
export function runTmpCommand(action, options) {
    const stateDir = join(getOmcRoot(options.cwd), 'state');
    switch (action) {
        case 'status': {
            const rows = listTempTracked(stateDir);
            if (rows.length === 0)
                return 'No tracked temp files.';
            return rows
                .map((row) => `[${row.category}] ${row.path} (${row.size} B, tracked ${row.trackedAt}, session ${row.sessionId})`)
                .join('\n');
        }
        case 'dry-run': {
            const { candidates } = sweepTempCleanup({ stateDir, dryRun: true });
            if (candidates.length === 0)
                return 'Nothing to delete.';
            return `Would delete ${candidates.length} file(s):\n${formatPaths(candidates)}`;
        }
        case 'clean': {
            const { deleted } = sweepTempCleanup({ stateDir });
            if (deleted.length === 0)
                return 'Nothing to delete.';
            return `Deleted ${deleted.length} file(s):\n${formatPaths(deleted)}`;
        }
        case 'forget': {
            if (!options.filePath)
                throw new Error('omc tmp forget needs a path');
            const removed = forgetTempPath({ stateDir, filePath: options.filePath });
            return removed > 0
                ? `Forgot ${removed} tracked row(s); the file stays.`
                : `Not tracked: ${options.filePath}`;
        }
    }
}
