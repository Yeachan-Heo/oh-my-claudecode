/**
 * Reads and writes the `env` values of the user's settings.json. Claude Code passes that env to the hook processes too, so a
 * switch reaches them. The settings from before the first write are kept as settings.json.bak; the merge runs in
 * scripts/settings-merge.mjs, which writes the result atomically and reads its input before it replaces it.
 *
 * Messages from this module never carry a value read from the file, and never the output of the merge script.
 */
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { getRuntimePackageRoot } from '../../utils/package-dir.js';
import { atomicWriteFileSync, ensureDirSync, userFileWriteTarget } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
/** The switch is already set to another value in settings.json; nothing was written. */
export class SwitchConflictError extends Error {
}
const LOCK_TIMEOUT_MS = 5000;
/** The variables whose items name tool groups. The tool registry matches a group name without case (scripts/lib/tool-groups.mjs). */
export const TOOL_GROUP_VARIABLES = ['OMC_ENABLE_TOOLS', 'OMC_DISABLE_TOOLS'];
/** Drawn once per process: a revision means something only inside the process that read the value, and is never written out. */
const REVISION_KEY = randomBytes(32);
/** The fingerprint of a value of settings.json, to tell whether it changed after it was read. */
export function revisionOf(value) {
    const text = value === undefined ? 'absent' : `value ${JSON.stringify(value)}`;
    return createHmac('sha256', REVISION_KEY).update(text).digest('hex');
}
const SettingsObjectSchema = z
    .object({ env: z.record(z.string(), z.unknown()).optional() })
    .passthrough();
function settingsPaths() {
    const settingsPath = join(getClaudeConfigDir(), 'settings.json');
    return { settingsPath, targetPath: userFileWriteTarget(settingsPath) };
}
/** The env object of the settings.json at `targetPath`. A broken file gives a fixed sentence, never its text. */
function readEnvObject(targetPath) {
    const text = readFileSync(targetPath, 'utf8').replace(/^\uFEFF/, '');
    let settings;
    try {
        settings = JSON.parse(text);
    }
    catch {
        throw new Error(`settings.json is not valid JSON: ${targetPath}`);
    }
    const parsed = SettingsObjectSchema.safeParse(settings);
    if (!parsed.success)
        throw new Error(`settings.json has an unexpected shape: ${targetPath}`);
    return parsed.data.env ?? {};
}
function valueIn(env, name) {
    return Object.hasOwn(env, name) ? env[name] : undefined;
}
/** The value of `env[name]` in the user's settings.json; undefined when the file or the name is missing. */
export function readUserSettingsEnv(name) {
    const { targetPath } = settingsPaths();
    return existsSync(targetPath) ? valueIn(readEnvObject(targetPath), name) : undefined;
}
/**
 * Applies `changes` to `env` of the user's settings.json in one write. The lock and the read are inside this function: each
 * change is compared with the value that was read before the lock, and a mismatch refuses that change only. Changes to one list
 * fold in order and keep the items they do not name. Returns one result per change, in the same order. Throws when the file cannot
 * be read; a failed write gives `failed` results and leaves the file as it was.
 */
export function writeUserSettingsChanges(changes) {
    const { settingsPath, targetPath } = settingsPaths();
    ensureDirSync(dirname(targetPath));
    return withFileLockSync(lockPathFor(targetPath), () => applyUnderLock(settingsPath, targetPath, changes), { timeoutMs: LOCK_TIMEOUT_MS });
}
/** The items of a list variable: the variable's text, or `unsetItems` when the variable is absent. Null when it is not text. */
function listOf(value, unsetItems) {
    if (value === undefined)
        return [...unsetItems];
    if (typeof value !== 'string')
        return null;
    return value.split(',').map((item) => item.trim()).filter((item) => item !== '');
}
/** Whether `a` and `b` name the same item of `variable`: a tool group is matched without case. */
function sameItem(variable, a, b) {
    return TOOL_GROUP_VARIABLES.includes(variable) ? a.toLowerCase() === b.toLowerCase() : a === b;
}
function withItem(variable, list, item) {
    return list.some((listed) => sameItem(variable, listed, item)) ? [...list] : [...list, item];
}
function sameItems(a, b) {
    return a.length === b.length && a.every((item, index) => item === b[index]);
}
/** The items of a list after one item change. `reset` brings back an item of `unsetItems` and removes any other. */
function itemsAfter(change, list, unsetItems) {
    if (change.to === 'on')
        return withItem(change.name, list, change.item);
    if (change.to === 'reset' && unsetItems.includes(change.item))
        return withItem(change.name, list, change.item);
    return list.filter((item) => !sameItem(change.name, item, change.item));
}
/** The text that holds `items`: undefined (no variable) when they are the default, otherwise the joined items; none is ''. */
function textOf(items, unsetItems) {
    return sameItems(items, unsetItems) ? undefined : items.join(',');
}
function applyUnderLock(settingsPath, targetPath, changes) {
    const exists = existsSync(targetPath);
    const original = exists ? readEnvObject(targetPath) : {};
    const originalOf = (name) => valueIn(original, name);
    // The value of each name after the changes so far. A name that no change reaches is not in this map.
    const after = new Map();
    const valueSoFar = (name) => (after.has(name) ? after.get(name) : originalOf(name));
    const refusal = [];
    const altered = [];
    changes.forEach((change, index) => {
        const name = change.name;
        if (revisionOf(originalOf(name)) !== change.expected) {
            refusal[index] = `${name} was changed after it was read; it was not changed.`;
            return;
        }
        const previous = valueSoFar(name);
        if (change.kind === 'value') {
            const next = change.to === 'reset' ? undefined : change.to;
            altered[index] = next !== previous;
            after.set(name, next);
            return;
        }
        const unsetItems = change.unsetItems ?? [];
        const list = listOf(previous, unsetItems);
        if (list === null) {
            refusal[index] = `${name} is not a text value; it was not changed.`;
            return;
        }
        const items = itemsAfter(change, list, unsetItems);
        if (sameItems(items, list))
            return;
        altered[index] = true;
        after.set(name, textOf(items, unsetItems));
    });
    // Only the names whose final value differs from the file get a write; a value that ends where it started is not written.
    const patch = new Map();
    for (const [name, value] of after) {
        if (value !== originalOf(name))
            patch.set(name, value ?? null);
    }
    let writeFailed = false;
    if (patch.size > 0) {
        try {
            writeEnvPatch(settingsPath, targetPath, exists, patch);
        }
        catch {
            writeFailed = true;
        }
    }
    return changes.map((change, index) => {
        const name = change.name;
        const refused = refusal[index];
        if (refused !== undefined)
            return { name, status: 'refused', message: refused };
        if (!altered[index] || !patch.has(name))
            return { name, status: 'unchanged', message: `${name}: already as requested.` };
        if (writeFailed)
            return { name, status: 'failed', message: `${name}: settings.json was not changed.` };
        return { name, status: 'changed', message: `${name}: changed.` };
    });
}
/** Merges `patch` into `env` through scripts/settings-merge.mjs. Its output is discarded: a value in it must not reach a message. */
function writeEnvPatch(settingsPath, targetPath, exists, patch) {
    if (!exists)
        atomicWriteFileSync(targetPath, '{}\n');
    // The first copy is kept, so a later switch does not replace the user's own settings in the backup.
    const backupPath = `${settingsPath}.bak`;
    if (!existsSync(backupPath))
        copyFileSync(targetPath, backupPath);
    const dir = mkdtempSync(join(tmpdir(), 'omc-settings-env-'));
    try {
        const patchPath = join(dir, 'patch.json');
        // A null value removes the variable (RFC 7396).
        writeFileSync(patchPath, JSON.stringify({ env: Object.fromEntries(patch) }), { mode: 0o600 });
        execFileSync(process.execPath, [
            join(getRuntimePackageRoot(), 'scripts', 'settings-merge.mjs'),
            '--settings', targetPath,
            '--output', targetPath,
            '--patch', patchPath,
        ], { stdio: 'ignore' });
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
export function writeSwitchToUserSettings(entry, options = {}) {
    const current = readUserSettingsEnv(entry.env);
    if (current === entry.value)
        return;
    if (current !== undefined && options.force !== true) {
        // --force replaces the whole value. A comma-separated value holds other points, which the user must keep by hand.
        const listNote = typeof current === 'string' && current.includes(',')
            ? ` It lists other points; to keep them, edit ${entry.env} in settings.json to add ${entry.value} instead of using --force.`
            : '';
        throw new SwitchConflictError(`${entry.env} is set to another value in settings.json; it was not changed. ` +
            `To set it to ${JSON.stringify(entry.value)}, run: omc whats-new record ${entry.id} on --force.${listNote}`);
    }
    const [result] = writeUserSettingsChanges([
        { kind: 'value', name: entry.env, to: entry.value, expected: revisionOf(current) },
    ]);
    if (result.status === 'refused')
        throw new SwitchConflictError(result.message);
    if (result.status === 'failed')
        throw new Error(result.message);
}
