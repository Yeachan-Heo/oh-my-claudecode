/**
 * The files of the code index: the tracked and untracked files of the git repository that git does not ignore, up to
 * 1 MB each. Reads only the names and the stat of each file; the content is read when a file is parsed.
 */
import { execFileSync } from 'child_process';
import { lstatSync, realpathSync, statSync } from 'fs';
import { join, sep } from 'path';
export const CODE_INDEX_MAX_BYTES = 1024 * 1024;
/**
 * The indexable files of the repository at root, sorted by path. Throws when root is not a git repository, and when git
 * lists more than maxEntries names: the names are counted before any file is stat-ed.
 */
export function listCodeFiles(root, maxEntries = Infinity) {
    const output = execFileSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
        encoding: 'utf-8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    // A conflicted path is listed once per stage, so the names are made unique.
    const names = [...new Set(output.split('\0').filter((path) => path !== '' && !path.startsWith('.omc/')))];
    if (names.length > maxEntries)
        throw new Error(`The repository lists ${names.length} files; the limit is ${maxEntries}`);
    const listed = new Set(names);
    const files = [];
    const realRoot = realpathSync(root);
    for (const path of names) {
        let stats;
        try {
            // A symlink counts only when its target is a file that git lists in this repository, so ignored files and the
            // .omc folder stay out. The content of the target is read later. realpath runs for symlinks only.
            if (lstatSync(join(root, path)).isSymbolicLink()) {
                const target = realpathSync(join(root, path));
                if (!target.startsWith(realRoot + sep))
                    continue;
                if (!listed.has(target.slice(realRoot.length + 1).split(sep).join('/')))
                    continue;
            }
            stats = statSync(join(root, path));
        }
        catch {
            // Listed but deleted in the working tree, or a link that does not resolve.
            continue;
        }
        if (!stats.isFile() || stats.size > CODE_INDEX_MAX_BYTES)
            continue;
        files.push({ path, size: stats.size, mtimeMs: stats.mtimeMs });
    }
    return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
