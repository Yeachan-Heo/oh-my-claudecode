import { existsSync, statSync } from 'fs';
export function getSessionFile(target) {
    // JSON reports recheck existence after reading, even when the sort already supplied metadata.
    if (!existsSync(target.filePath))
        return { ...target, mtimeMs: 0, size: 0 };
    if ('mtimeMs' in target)
        return target;
    const { mtimeMs, size } = statSync(target.filePath);
    return { ...target, mtimeMs, size };
}
export function uniqueSortedTargets(targets) {
    const seen = new Set();
    const files = [];
    for (const target of targets) {
        const key = `${target.sourceType}:${target.filePath}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        files.push(getSessionFile(target));
    }
    // Keep discovery order on ties, including when named scopes overlap.
    return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}
