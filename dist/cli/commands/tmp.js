/**
 * `omc tmp` — inspect and clean the temp files tracked under OMC_TEMP_CLEANUP (scripts/lib/temp-tracker.mjs),
 * track a file by hand, and delete stale OMC temp directories with `deep`.
 */
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { deleteDeepCandidates, forgetTempPath, listDeepCandidates, listTempTracked, previewDeepCandidates, recordTempFile, sweepTempCleanup, } from '../../../scripts/lib/temp-tracker.mjs';
/** Rows written by `omc tmp track` belong to this session id; no session ends under it, so its rows wait for `forget`. */
const MANUAL_SESSION_ID = 'manual';
/**
 * A path as it is printed: C0, DEL and C1 control characters are written as \xNN, so a file name cannot clear or move the
 * lines around it in the terminal.
 */
function printable(path) {
    let out = '';
    for (const ch of path) {
        const code = ch.codePointAt(0) ?? 0;
        out += code < 0x20 || (code >= 0x7f && code <= 0x9f) ? '\\x' + code.toString(16).padStart(2, '0') : ch;
    }
    return out;
}
function formatPaths(paths) {
    return paths.map((path) => `  ${printable(path)}`).join('\n');
}
function done(output, exitCode = 0) {
    return { output, exitCode };
}
function realpathOr(path) {
    try {
        return realpathSync(path);
    }
    catch {
        return resolve(path);
    }
}
/**
 * The cwd is the project for the project-dir rule only when it lies strictly inside the temp root. A cwd at or above the
 * temp root would otherwise make every temp file look like project content.
 */
function projectDirOf(cwd) {
    const rel = relative(realpathOr(tmpdir()), realpathOr(cwd));
    const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    return inside ? cwd : undefined;
}
/** Runs one `omc tmp` action against the tracked state of the project at `cwd`; the exit code is 0 unless refused. */
export function runTmpCommand(action, options) {
    const stateDir = join(getOmcRoot(options.cwd), 'state');
    switch (action) {
        case 'status': {
            const rows = listTempTracked(stateDir);
            if (rows.length === 0)
                return done('No tracked temp files.');
            return done(rows
                .map((row) => `[${row.category}] ${printable(row.path)} (${row.size} B, tracked ${row.trackedAt}, session ${row.sessionId})`)
                .join('\n'));
        }
        case 'dry-run': {
            const { candidates } = sweepTempCleanup({ stateDir, dryRun: true });
            if (candidates.length === 0)
                return done('Nothing to delete.');
            return done(`Would delete ${candidates.length} file(s):\n${formatPaths(candidates)}`);
        }
        case 'clean': {
            const { deleted } = sweepTempCleanup({ stateDir });
            if (deleted.length === 0)
                return done('Nothing to delete.');
            return done(`Deleted ${deleted.length} file(s):\n${formatPaths(deleted)}`);
        }
        case 'forget': {
            if (!options.filePath)
                throw new Error('omc tmp forget needs a path');
            const removed = forgetTempPath({ stateDir, filePath: options.filePath });
            return done(removed > 0 ? `Forgot ${removed} tracked row(s); the file stays.` : `Not tracked: ${printable(options.filePath)}`);
        }
        case 'track': {
            if (!options.filePath || !options.category)
                throw new Error('omc tmp track needs a path and a category (test or temp)');
            const path = resolve(options.cwd, options.filePath);
            const result = recordTempFile({
                stateDir,
                sessionId: MANUAL_SESSION_ID,
                filePath: path,
                category: options.category,
                projectDir: projectDirOf(options.cwd),
            });
            if (!result.ok)
                return done(`Refused by rule ${result.rule}: ${printable(path)}`, 1);
            if (result.added)
                return done(`Tracked ${printable(result.path)} as ${options.category}.`);
            if (result.refreshed)
                return done(`Updated ${printable(result.path)} as ${options.category}.`);
            return done(`Already tracked: ${printable(result.path)}`);
        }
        case 'deep': {
            if (!options.yes) {
                // Lists only what --yes deletes: a tracked row that --yes would only drop is not shown.
                const preview = previewDeepCandidates({ stateDir });
                const shown = [...preview.dirs, ...preview.files];
                if (shown.length === 0)
                    return done('Nothing to delete.');
                return done(`Would delete ${shown.length} item(s); run with --yes to delete:\n${formatPaths(shown)}`, 1);
            }
            const candidates = listDeepCandidates({ stateDir });
            const items = [...candidates.dirs, ...candidates.files];
            if (items.length === 0)
                return done('Nothing to delete.');
            const deleted = deleteDeepCandidates({ stateDir, ...candidates });
            const left = items.filter((item) => !deleted.includes(item));
            if (left.length === 0)
                return done(`Deleted ${deleted.length} item(s):\n${formatPaths(deleted)}`);
            // Some items were not deleted; the cleanup log records the reason for each.
            const head = deleted.length === 0 ? '' : `Deleted ${deleted.length} item(s):\n${formatPaths(deleted)}\n`;
            return done(`${head}Not deleted; see temp-cleanup.log:\n${formatPaths(left)}`, 1);
        }
    }
}
