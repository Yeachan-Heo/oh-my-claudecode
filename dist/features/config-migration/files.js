import { chmodSync, existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
/** Reads a JSON object and throws on malformed input, so a broken file is never overwritten. */
export function readJsonObjectStrict(path) {
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(path, 'utf-8'));
    }
    catch (error) {
        throw new Error(`Cannot parse ${path}: ${error.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Expected a JSON object in ${path}`);
    }
    return parsed;
}
export function readBytesOrNull(path) {
    return existsSync(path) ? readFileSync(path) : null;
}
export function isRecord(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
/**
 * Writes state that can hold user content (copies, entries before a change).
 * The file is readable by its owner only.
 */
export function writeProtectedFile(path, content) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path, content);
    chmodSync(path, 0o600);
}
