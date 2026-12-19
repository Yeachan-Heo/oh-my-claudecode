import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';
import { withFileLockSync } from '../lib/file-lock.js';
import { resolveOmcPath } from '../lib/worktree-paths.js';
const REGISTRY_PATH = 'state/plan-attest.json';
const REGISTRY_LOCK_PATH = 'state/plan-attest.lock';
const REGISTRY_LOCK_TIMEOUT_MS = 10000;
export function sha256Hex(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}
export function normalizePlanCheckboxes(content) {
    return content.replace(/^([ \t]*[-*][ \t]*)\[[xX]\]/gm, '$1[ ]');
}
function registryFile(root) {
    return resolveOmcPath(REGISTRY_PATH, root);
}
function readRegistry(file) {
    if (!existsSync(file))
        return { version: 1, plans: {} };
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || parsed.plans === null || typeof parsed.plans !== 'object') {
        throw new Error(`plan attestation registry has no plans object: ${file}`);
    }
    return { version: 1, plans: parsed.plans };
}
/**
 * Record the current text of a plan file as its attested version.
 * With `checkboxOnly`, the file must already have an attested version and differ from it only in checkbox state.
 */
export function attestPlan(planFile, options = {}) {
    const path = resolve(planFile);
    const content = readFileSync(path, 'utf8');
    const root = options.root ?? process.cwd();
    const file = registryFile(root);
    const sha = sha256Hex(content);
    const normalizedSha = sha256Hex(normalizePlanCheckboxes(content));
    mkdirSync(dirname(file), { recursive: true });
    return withFileLockSync(resolveOmcPath(REGISTRY_LOCK_PATH, root), () => {
        const registry = readRegistry(file);
        const previous = registry.plans[path];
        if (options.checkboxOnly) {
            if (previous === undefined) {
                throw new Error(`no attested version of ${path}; attest the full plan first`);
            }
            if (normalizedSha !== previous.normalizedSha256) {
                throw new Error(`${path} changed beyond checkboxes since its attested version; attest the full plan`);
            }
        }
        const entry = {
            mode: options.checkboxOnly ? 'checkbox-only' : 'full',
            sha256: sha,
            normalizedSha256: normalizedSha,
            attestedAt: new Date().toISOString(),
        };
        registry.plans[path] = entry;
        atomicWriteFileSync(file, `${JSON.stringify(registry, null, 2)}\n`);
        return entry;
    }, { timeoutMs: REGISTRY_LOCK_TIMEOUT_MS });
}
