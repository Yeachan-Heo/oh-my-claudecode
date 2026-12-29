import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RESTORE_INTENT_FILE, RESTORE_RECEIPT_FILE } from './constants.js';
import { sha256Hex } from './format.js';
/** The SHA-256 of every file of a checked archive, by path. */
export function digestsOfArchive(parsed) {
    return new Map(parsed.files.map((file) => [file.path, sha256Hex(file.data)]));
}
/**
 * The SHA-256 of every regular file under a restored directory, by '/'-separated path. The two
 * restore bookkeeping files at the top of the directory are not part of the backup and are left out.
 * Symbolic links are not followed.
 */
export function digestsOfDirectory(directory) {
    const digests = new Map();
    const walk = (relDir) => {
        const dir = relDir === '' ? directory : join(directory, relDir);
        const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
        for (const entry of entries) {
            const relPath = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
            if (relDir === '' && (entry.name === RESTORE_INTENT_FILE || entry.name === RESTORE_RECEIPT_FILE))
                continue;
            if (entry.isDirectory()) {
                walk(relPath);
            }
            else if (entry.isFile()) {
                digests.set(relPath, sha256Hex(readFileSync(join(directory, ...relPath.split('/')))));
            }
        }
    };
    walk('');
    return digests;
}
export function diffDigests(before, after) {
    const added = [];
    const removed = [];
    const changed = [];
    for (const [path, digest] of after) {
        const previous = before.get(path);
        if (previous === undefined)
            added.push(path);
        else if (previous !== digest)
            changed.push(path);
    }
    for (const path of before.keys()) {
        if (!after.has(path))
            removed.push(path);
    }
    return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
}
