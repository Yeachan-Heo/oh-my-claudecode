import { randomBytes } from 'crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from 'fs';
import { basename, dirname, join } from 'path';
import { extractClaudeMcpRegistry, getClaudeMcpConfigPath, getCodexConfigPath, getUnifiedMcpRegistryPath, getUnifiedMcpRegistryStatePath, readUnifiedMcpRegistryRawStrict, syncUnifiedMcpRegistryTargets, writeUnifiedMcpRegistry, } from '../../installer/mcp-registry.js';
import { atomicReplaceUserFileSync, atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { resolveOmcPath } from '../../lib/worktree-paths.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { isRecord, readBytesOrNull, readJsonObjectStrict, writeProtectedFile } from './files.js';
import { canonicalJson, sha256Entry, sha256Text } from './hash.js';
const MANIFEST_SCHEMA_VERSION = 1;
const ENTRIES_BEFORE_FILE = 'entries-before.json';
const USER_BEFORE_FILE = 'user-before.json';
const MANIFEST_FILE = 'manifest.json';
const MCP_CONFIG_FILE = '.mcp.json';
const BACKUP_DIR = 'files';
const ID_PATTERN = /^[A-Za-z0-9-]+$/;
function newMigrationId() {
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '');
    return `${stamp}-${randomBytes(3).toString('hex')}`;
}
function assertMigrationId(id) {
    if (!ID_PATTERN.test(id)) {
        throw new Error(`Invalid migration id: ${id}`);
    }
}
function manifestPathFor(id, projectRoot) {
    return resolveOmcPath(`migrations/${id}/manifest.json`, projectRoot);
}
function stateDirFor(id) {
    return getGlobalOmcStatePath('migrations', id);
}
/**
 * A user-scope migration keeps its manifest in the global state directory, next to its entries, so that rollback finds it
 * from any directory. A project-scope migration keeps it in the project's .omc.
 */
function locateManifest(id, projectRoot) {
    const global = join(stateDirFor(id), MANIFEST_FILE);
    return existsSync(global) ? global : manifestPathFor(id, projectRoot);
}
function modeOf(path) {
    return existsSync(path) ? statSync(path).mode & 0o777 : null;
}
function serverKey(record) {
    return `${record.scope}\n${record.name}`;
}
function isWritable(item, options) {
    const hasPayload = item.kind === 'mcp' ? item.entry !== undefined : item.writes !== undefined;
    if (!hasPayload)
        return false;
    return item.action === 'add'
        || item.action === 'add-import'
        || (item.action === 'conflict' && options.overwrite);
}
/** A server named `__proto__` is never written: the registry readers drop that name, so rollback could not undo it. */
const PROTO_NAME_REASON = 'the name __proto__ is not written: the registry readers do not carry it, so rollback could not undo it';
function isProtoName(item) {
    return item.kind === 'mcp' && item.name === '__proto__';
}
function toApplied(item, reason) {
    return {
        kind: item.kind,
        ...(item.name !== undefined ? { name: item.name } : {}),
        action: item.action,
        ...(item.target !== undefined ? { target: item.target } : {}),
        ...(reason !== undefined ? { reason } : {}),
    };
}
function beforeEntryOf(entriesBefore, scope, name) {
    return entriesBefore.find(entry => entry.scope === scope && entry.name === name)?.entry ?? null;
}
/** The entry under this name, own keys only: a server named `constructor` must not read Object.prototype. */
function ownEntry(registry, name) {
    return registry && Object.hasOwn(registry, name) ? registry[name] : null;
}
/** The value under this name, own keys only, or null when the object has no such key. */
function ownValue(record, name) {
    return Object.hasOwn(record, name) ? record[name] : null;
}
/**
 * The mcpServers object ~/.claude.json holds, read strictly. Null when the file or the key is absent, so an absent key is a state
 * of its own and not an empty object. An unreadable file throws rather than read as none.
 */
function readClaudeMcpServersStrict() {
    const path = getClaudeMcpConfigPath();
    if (!existsSync(path))
        return null;
    const doc = readJsonObjectStrict(path);
    return isRecord(doc.mcpServers) ? doc.mcpServers : null;
}
/** Stores an entry as an own key, never through an inherited property. */
function setOwnEntry(registry, name, entry) {
    Object.defineProperty(registry, name, { value: entry, enumerable: true, writable: true, configurable: true });
}
function encodeBytes(bytes) {
    return bytes === null ? null : bytes.toString('base64');
}
function decodeBytes(stored) {
    return stored === null ? null : Buffer.from(stored, 'base64');
}
function hashOrNull(bytes) {
    return bytes === null ? null : sha256Text(bytes);
}
/** The hash of an mcpServers object, over its canonical JSON so key order does not matter. Null when the key is absent. */
function serversHash(servers) {
    return servers === null ? null : sha256Text(canonicalJson(servers));
}
/** The hash of every entry by name. */
function entryHashes(servers) {
    return Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, sha256Entry(entry)]));
}
/**
 * The reason a target that exists cannot take its bytes back at rollback, or null when it can. A second hard link would be split by
 * the rename, and a file or directory that cannot be written stops the write. A missing target, or a link to one, is created, so it
 * is not checked.
 */
function replaceabilityRefusal(path) {
    if (!existsSync(path))
        return null;
    const target = lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
    if (lstatSync(target).nlink > 1)
        return 'hard-links';
    try {
        accessSync(target, constants.W_OK);
        accessSync(dirname(target), constants.W_OK);
    }
    catch {
        return 'not-writable';
    }
    return null;
}
/** The user-scope targets before apply. */
function captureUserBefore() {
    return {
        registry: encodeBytes(readBytesOrNull(getUnifiedMcpRegistryPath())),
        registryState: encodeBytes(readBytesOrNull(getUnifiedMcpRegistryStatePath())),
        codex: encodeBytes(readBytesOrNull(getCodexConfigPath())),
        claudeServers: readClaudeMcpServersStrict(),
    };
}
/**
 * The user-scope targets as they are after the sync. Undefined when one of them cannot be read: the rollback then accepts
 * only the state before apply, and refuses the rest with the same message.
 */
function captureUserAfter() {
    try {
        const registryBytes = readBytesOrNull(getUnifiedMcpRegistryPath());
        const registry = registryOf(registryBytes);
        const claudeServers = readClaudeMcpServersStrict();
        return {
            registry: hashOrNull(registryBytes),
            registryNames: entryHashes(registry),
            registryState: hashOrNull(readBytesOrNull(getUnifiedMcpRegistryStatePath())),
            codex: hashOrNull(readBytesOrNull(getCodexConfigPath())),
            claudeServers: serversHash(claudeServers),
            claudeNames: entryHashes(claudeServers ?? {}),
        };
    }
    catch {
        return undefined;
    }
}
/** Writes the plan's items. The order is fixed: read the before state, persist
 * entries and copies before the first target write, write the targets, then
 * write the manifest. Without a manifest there is nothing to roll back, so a
 * failure part-way writes the manifest for what was written, and reports its id.
 */
export function applyMigrationPlan(plan, options) {
    const id = newMigrationId();
    const stateDir = stateDirFor(id);
    const manifestPath = plan.scope === 'user' ? join(stateDir, MANIFEST_FILE) : manifestPathFor(id, plan.projectRoot);
    const toWrite = plan.items.filter(item => isWritable(item, options) && !isProtoName(item));
    const projectItems = toWrite.filter(item => item.kind === 'mcp' && item.scope === 'project');
    const userItems = toWrite.filter(item => item.kind === 'mcp' && item.scope === 'user');
    const fileItems = toWrite.filter(item => item.kind !== 'mcp');
    // Phase 1: read the before state.
    const entriesBefore = [];
    let projectTarget = null;
    if (projectItems.length > 0) {
        const path = join(plan.projectRoot, MCP_CONFIG_FILE);
        const before = readBytesOrNull(path);
        const doc = before ? readJsonObjectStrict(path) : {};
        const beforeEntries = extractClaudeMcpRegistry(doc);
        const rawServers = isRecord(doc.mcpServers) ? doc.mcpServers : {};
        for (const item of projectItems) {
            const name = item.name ?? '';
            entriesBefore.push({ scope: 'project', name, entry: Object.hasOwn(rawServers, name) ? rawServers[name] : null });
        }
        projectTarget = { path, before, mode: modeOf(path), doc, beforeEntries };
    }
    // The merge read below takes the registry file as it is (a legacy location included), so the write changes only the imported entries. Rollback restores
    // the registry file at its main path only, the one apply writes.
    const registryMerged = userItems.length > 0 ? readUnifiedMcpRegistryRawStrict() : null;
    const userBefore = userItems.length > 0 ? captureUserBefore() : null;
    const fileBefore = new Map();
    const fileModeBefore = new Map();
    for (const item of fileItems) {
        for (const write of item.writes ?? []) {
            fileBefore.set(write.path, readBytesOrNull(write.path));
            fileModeBefore.set(write.path, modeOf(write.path));
        }
    }
    // Phase 2: persist what rollback needs before any target changes.
    writeProtectedFile(join(stateDir, ENTRIES_BEFORE_FILE), JSON.stringify(entriesBefore, null, 2));
    if (userBefore)
        writeProtectedFile(join(stateDir, USER_BEFORE_FILE), JSON.stringify(userBefore, null, 2));
    let backupIndex = 0;
    const persistBackup = (before) => {
        if (before === null)
            return null;
        const relative = `${BACKUP_DIR}/${backupIndex++}`;
        writeProtectedFile(join(stateDir, relative), before);
        return relative;
    };
    const backups = new Map();
    const projectBackup = projectTarget ? persistBackup(projectTarget.before) : null;
    if (projectTarget && projectBackup)
        backups.set(projectTarget.path, projectBackup);
    for (const [path, before] of fileBefore) {
        const relative = persistBackup(before);
        if (relative)
            backups.set(path, relative);
    }
    // Phase 3: write the targets. Every planned file gets its record here, before the first file write, with its hash from before apply
    // and from apply: a process that dies part-way leaves rollback a record for each file, and a file not yet written still matches its
    // hash from before.
    const servers = [];
    const files = [];
    for (const item of fileItems) {
        for (const write of item.writes ?? []) {
            const before = fileBefore.get(write.path) ?? null;
            files.push({
                path: write.path,
                kind: 'file',
                existedBefore: before !== null,
                sha256Before: before ? sha256Text(before) : null,
                sha256After: sha256Text(write.content),
                backup: backups.get(write.path) ?? null,
                modeBefore: fileModeBefore.get(write.path) ?? null,
            });
        }
    }
    const written = [];
    // The files whose write began. Only their records go into a manifest written after a failure.
    const started = new Set();
    // Set only once the user-scope targets have been read after the sync; see captureUserAfter.
    let userAfter;
    // The imported user servers that Codex keeps from its own manual table; set by the sync below.
    let codexKept = [];
    const manifestOf = (fileRecords = files) => ({
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        id,
        createdAt: new Date().toISOString(),
        from: plan.from,
        scope: plan.scope,
        servers,
        files: fileRecords,
        ...(userAfter ? { userAfter } : {}),
    });
    try {
        if (projectTarget) {
            const nextServers = {
                ...(isRecord(projectTarget.doc.mcpServers) ? projectTarget.doc.mcpServers : {}),
            };
            for (const item of projectItems) {
                const name = item.name ?? '';
                setOwnEntry(nextServers, name, item.entry);
                const before = ownEntry(projectTarget.beforeEntries, name);
                servers.push({ name, scope: 'project', sha256Before: before ? sha256Entry(before) : null, sha256After: sha256Entry(item.entry) });
            }
            atomicWriteJsonSync(projectTarget.path, { ...projectTarget.doc, mcpServers: nextServers }, undefined, undefined, true);
            // Recorded right after the atomic write and before the mode is set: a failing chmod then still leaves a record for rollback.
            files.push({
                path: projectTarget.path,
                kind: 'mcp-config',
                existedBefore: projectTarget.before !== null,
                sha256Before: projectTarget.before ? sha256Text(projectTarget.before) : null,
                sha256After: sha256Text(readFileSync(projectTarget.path)),
                backup: projectBackup,
                modeBefore: projectTarget.mode,
            });
            if (projectTarget.mode !== null)
                chmodSync(projectTarget.path, projectTarget.mode);
            for (const item of projectItems)
                written.push(toApplied(item));
        }
        if (userBefore) {
            const next = { ...(registryMerged ?? {}) };
            try {
                for (const item of userItems) {
                    const name = item.name ?? '';
                    setOwnEntry(next, name, item.entry);
                    servers.push({ name, scope: 'user' });
                }
                // Written before the first target write: a process that dies from here on still has the records for rollback.
                atomicWriteJsonSync(manifestPath, manifestOf());
                writeUnifiedMcpRegistry(next);
                const sync = syncUnifiedMcpRegistryTargets({});
                codexKept = sync.result.codexSkippedNames.filter(name => userItems.some(item => item.name === name));
            }
            finally {
                // Taken also when the sync threw: rollback compares against what the targets hold now, whatever the sync left.
                userAfter = captureUserAfter();
                // Written as soon as the targets are read, so a process that dies now still holds userAfter. A failed write is left to the
                // next write of the manifest, which reports it.
                if (userAfter) {
                    try {
                        atomicWriteJsonSync(manifestPath, manifestOf());
                    }
                    catch {
                        // reported by the next write of the manifest
                    }
                }
            }
            for (const item of userItems)
                written.push(toApplied(item));
        }
        // Written before the first file write, so a process that dies in the file phase leaves a manifest with a record for every file.
        if (fileItems.length > 0)
            atomicWriteJsonSync(manifestPath, manifestOf());
        for (const item of fileItems) {
            for (const write of item.writes ?? []) {
                const beforeMode = fileModeBefore.get(write.path) ?? null;
                // The source's mode when it has one, else the target's own: a rewritten file keeps the mode it had.
                const mode = write.mode ?? beforeMode ?? undefined;
                started.add(write.path);
                atomicWriteFileSync(write.path, write.content);
                if (mode !== undefined)
                    chmodSync(write.path, mode);
            }
            written.push(toApplied(item));
        }
    }
    catch (error) {
        // What was written stays in place. The manifest records it, so rollback can undo it; the id is named in the error. A file after the
        // one that failed was never touched, so it gets no record: another apply may write it before this migration is rolled back.
        try {
            atomicWriteJsonSync(manifestPath, manifestOf(files.filter(file => file.kind === 'mcp-config' || started.has(file.path))));
        }
        catch {
            // the original failure is the one to report
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message} (migration ${id} is partly applied; undo it with omc migrate --rollback ${id})`);
    }
    // Phase 4: manifest. Names, scopes, hashes and file paths only, never values.
    try {
        atomicWriteJsonSync(manifestPath, manifestOf());
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message} (migration ${id} was applied, but its manifest could not be written)`);
    }
    const skipped = plan.items
        .filter(item => !toWrite.includes(item))
        .map(item => toApplied(item, isProtoName(item) ? PROTO_NAME_REASON : item.reason));
    return { id, manifestPath, written, skipped, codexKept, sideEffects: plan.sideEffects };
}
function readManifest(manifestPath, id) {
    const manifest = readJsonObjectStrict(manifestPath);
    if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION || manifest.id !== id) {
        throw new Error(`Unsupported migration manifest: ${manifestPath}`);
    }
    return manifest;
}
function readUserBefore(stateDir) {
    return readJsonObjectStrict(join(stateDir, USER_BEFORE_FILE));
}
function restoreFile(file, stateDir, result) {
    if (file.existedBefore && file.backup) {
        atomicWriteFileSync(file.path, readFileSync(join(stateDir, file.backup)));
        if (typeof file.modeBefore === 'number')
            chmodSync(file.path, file.modeBefore);
        result.restoredFiles.push(file.path);
        return;
    }
    if (existsSync(file.path)) {
        unlinkSync(file.path);
    }
    result.removedFiles.push(file.path);
}
/**
 * Removes or reverts project servers in .mcp.json, one server at a time, by hash. A server already at its state before apply
 * counts as done (an earlier rollback did it); a server changed since apply is refused and stays in the manifest.
 */
function rollbackProjectServers(projectRoot, records, entriesBefore, result, settled) {
    const path = join(projectRoot, MCP_CONFIG_FILE);
    const exists = existsSync(path);
    const doc = exists ? readJsonObjectStrict(path) : {};
    const current = extractClaudeMcpRegistry(doc);
    const nextServers = { ...(isRecord(doc.mcpServers) ? doc.mcpServers : {}) };
    // Settled only after the write below: a failed write must leave these records in the manifest for a retry.
    const undone = [];
    for (const record of records) {
        const now = ownEntry(current, record.name);
        const hash = now ? sha256Entry(now) : null;
        if (hash === record.sha256After) {
            undone.push(record);
            const before = beforeEntryOf(entriesBefore, 'project', record.name);
            if (before) {
                setOwnEntry(nextServers, record.name, before);
                result.reverted.push(record.name);
            }
            else {
                delete nextServers[record.name];
                result.removed.push(record.name);
            }
        }
        else if (hash === record.sha256Before) {
            settled.add(serverKey(record));
        }
        else {
            result.refused.push({ target: path, name: record.name, reason: 'changed-since-apply' });
        }
    }
    if (undone.length === 0) {
        return;
    }
    const next = { ...doc };
    if (Object.keys(nextServers).length > 0) {
        next.mcpServers = nextServers;
    }
    else {
        delete next.mcpServers;
    }
    if (exists || Object.keys(next).length > 0) {
        atomicWriteJsonSync(path, next);
    }
    for (const record of undone)
        settled.add(serverKey(record));
}
/** The registry a file holds as bytes: no file is no entries. Read as stored, with no normalization. */
function registryOf(bytes) {
    if (bytes === null)
        return {};
    const parsed = JSON.parse(bytes.toString('utf-8'));
    if (!isRecord(parsed)) {
        throw new Error(`Expected a JSON object in ${getUnifiedMcpRegistryPath()}`);
    }
    return parsed;
}
/** The snapshot of a file as it is now, or null when it does not exist. Taken before the file is read, so a later write refuses a file changed since. */
function userFileSnapshot(path) {
    if (!existsSync(path))
        return null;
    const target = lstatSync(path).isSymbolicLink() ? realpathSync(path) : path;
    const stats = statSync(target, { bigint: true });
    return { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
}
function readFileNow(path) {
    const snap = userFileSnapshot(path);
    return { bytes: readBytesOrNull(path), snap };
}
/**
 * Writes a user file. An existing file keeps its mode and owner, and a symbolic link stays a link: the content goes to the target.
 * A new file is created by atomicWriteFileSync, with mode 0600.
 */
function writeUserFile(path, content, snap) {
    if (snap === null) {
        mkdirSync(dirname(path), { recursive: true });
        atomicWriteFileSync(path, content);
        return;
    }
    atomicReplaceUserFileSync(path, content, snap);
}
/**
 * Writes a file back to its exact bytes from before apply, or removes it when it did not exist. A symbolic link stays: apply wrote
 * through it, so the file it points to is the one that goes.
 */
function restoreBytes(path, bytes, snap) {
    if (bytes === null) {
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
            if (existsSync(path))
                rmSync(realpathSync(path), { force: true });
        }
        else {
            rmSync(path, { force: true });
        }
        return;
    }
    writeUserFile(path, bytes, snap);
}
/**
 * Writes ~/.claude.json with its mcpServers set to `servers`, or without the key when null. The rest of the document is kept as
 * it was read.
 */
function writeClaudeServers(path, doc, servers, snap) {
    const next = { ...doc };
    if (servers === null) {
        delete next.mcpServers;
    }
    else {
        next.mcpServers = servers;
    }
    writeUserFile(path, `${JSON.stringify(next, null, 2)}\n`, snap);
}
/** Without a recorded state after apply (undefined) nothing is 'after'. */
function stateOf(nowHash, beforeHash, afterHash) {
    if (nowHash === beforeHash)
        return 'before';
    if (afterHash !== undefined && nowHash === afterHash)
        return 'after';
    return 'other';
}
/** The names whose entry now differs from the entry apply left: changed, added or removed. None without a recorded state after apply. */
function namesChanged(now, after) {
    if (after === undefined)
        return [];
    const names = new Set([...Object.keys(now), ...Object.keys(after)]);
    return [...names].filter(name => ownValue(now, name) !== ownValue(after, name));
}
/** One refusal per changed name, or one for the whole target when no name differs. */
function refusalsFor(target, names = []) {
    if (names.length === 0)
        return [{ target, reason: 'changed-since-apply' }];
    return names.map((name) => ({ target, name, reason: 'changed-since-apply' }));
}
/**
 * Undoes the user-scope records, all or nothing. Every target is read and judged first: each one is before apply, as apply left
 * it (after), or changed since (other). When one is changed, or one that rollback would write cannot take its bytes back (a second
 * hard link, a read-only file), nothing is written and every record stays in the manifest. Otherwise
 * the targets that are after go back to their state before apply, in the order ~/.claude.json, config.toml, the managed-server
 * state, the registry; then all records are settled together. The sync is never run here: it would rewrite the targets from the
 * registry.
 */
function rollbackUserScope(records, userBefore, userAfter, userBeforePath, result, settled) {
    const registryPath = getUnifiedMcpRegistryPath();
    const statePath = getUnifiedMcpRegistryStatePath();
    const codexPath = getCodexConfigPath();
    const claudePath = getClaudeMcpConfigPath();
    // Phase 1: read and judge every target. Nothing is written here, so a target that cannot be read throws before the first write.
    const registryBeforeBytes = decodeBytes(userBefore.registry);
    const registryBefore = registryOf(registryBeforeBytes);
    const registryFile = readFileNow(registryPath);
    const stateFile = readFileNow(statePath);
    const codexFile = readFileNow(codexPath);
    const claudeSnap = userFileSnapshot(claudePath);
    const claudeDoc = claudeSnap === null ? {} : readJsonObjectStrict(claudePath);
    const claudeNow = isRecord(claudeDoc.mcpServers) ? claudeDoc.mcpServers : null;
    const states = {
        claude: stateOf(serversHash(claudeNow), serversHash(userBefore.claudeServers), userAfter?.claudeServers),
        codex: stateOf(hashOrNull(codexFile.bytes), hashOrNull(decodeBytes(userBefore.codex)), userAfter?.codex),
        registryState: stateOf(hashOrNull(stateFile.bytes), hashOrNull(decodeBytes(userBefore.registryState)), userAfter?.registryState),
        registry: stateOf(hashOrNull(registryFile.bytes), hashOrNull(registryBeforeBytes), userAfter?.registry),
    };
    const refused = [];
    if (states.registry === 'other') {
        refused.push(...refusalsFor(registryPath, namesChanged(entryHashes(registryOf(registryFile.bytes)), userAfter?.registryNames)));
    }
    if (states.registryState === 'other')
        refused.push(...refusalsFor(statePath));
    if (states.codex === 'other')
        refused.push(...refusalsFor(codexPath));
    if (states.claude === 'other') {
        refused.push(...refusalsFor(claudePath, namesChanged(entryHashes(claudeNow ?? {}), userAfter?.claudeNames)));
    }
    // A target that rollback writes must take its bytes back. One that cannot refuses the whole user scope before the first write.
    const toWrite = [
        [claudePath, states.claude],
        [codexPath, states.codex],
        [statePath, states.registryState],
        [registryPath, states.registry],
    ];
    for (const [path, state] of toWrite) {
        const reason = state === 'after' ? replaceabilityRefusal(path) : null;
        if (reason)
            refused.push({ target: path, reason });
    }
    if (refused.length > 0) {
        result.refused.push(...refused);
        result.userBeforeFile = userBeforePath;
        if (userAfter === undefined)
            result.applyUnfinished = true;
        return;
    }
    // Phase 2: every target is before or after apply. Only the ones after are written, back to their state before apply.
    if (states.claude === 'after')
        writeClaudeServers(claudePath, claudeDoc, userBefore.claudeServers, claudeSnap);
    if (states.codex === 'after')
        restoreBytes(codexPath, decodeBytes(userBefore.codex), codexFile.snap);
    if (states.registryState === 'after')
        restoreBytes(statePath, decodeBytes(userBefore.registryState), stateFile.snap);
    if (states.registry === 'after')
        restoreBytes(registryPath, registryBeforeBytes, registryFile.snap);
    // Phase 3: every write has landed. All records are settled together and reported one by one.
    for (const record of records) {
        settled.add(serverKey(record));
        const hadEntry = Object.hasOwn(registryBefore, record.name)
            || (userBefore.claudeServers !== null && Object.hasOwn(userBefore.claudeServers, record.name));
        if (hadEntry) {
            result.reverted.push(record.name);
        }
        else {
            result.removed.push(record.name);
        }
    }
}
/**
 * Undoes one apply. A file whose bytes still match what apply wrote is restored
 * exactly. A project server whose entry still matches its recorded hash is removed
 * or reverted. User scope is all or nothing: when one of its four targets changed
 * since apply, nothing is written and every user record stays in the manifest, with
 * the changed targets named (a target that cannot take its bytes back counts too); otherwise every user target goes back to its state
 * before apply. Anything else changed since apply is refused and named. A rollback
 * that fails part-way leaves each target before or after apply, and rewrites the
 * manifest with the records it did not settle, so a retry is correct.
 */
export function rollbackMigration(id, projectRoot) {
    assertMigrationId(id);
    const manifestPath = locateManifest(id, projectRoot);
    if (!existsSync(manifestPath)) {
        throw new Error(`No migration ${id} under ${projectRoot}`);
    }
    const manifest = readManifest(manifestPath, id);
    const stateDir = stateDirFor(id);
    const entriesBefore = JSON.parse(readFileSync(join(stateDir, ENTRIES_BEFORE_FILE), 'utf-8'));
    const userRecords = manifest.servers.filter((server) => server.scope === 'user');
    const userBefore = userRecords.length > 0 ? readUserBefore(stateDir) : null;
    const result = {
        id,
        removed: [],
        reverted: [],
        restoredFiles: [],
        removedFiles: [],
        refused: [],
    };
    const settledFiles = new Set();
    const settledServers = new Set();
    // Writes the manifest with the records that are not settled yet, or removes the migration when none are left.
    const persistRemaining = () => {
        const remaining = {
            ...manifest,
            files: manifest.files.filter(file => !settledFiles.has(file.path)),
            servers: manifest.servers.filter(server => !settledServers.has(serverKey(server))),
        };
        if (remaining.files.length === 0 && remaining.servers.length === 0) {
            rmSync(stateDir, { recursive: true, force: true });
            rmSync(dirname(manifestPath), { recursive: true, force: true });
        }
        else {
            atomicWriteJsonSync(manifestPath, remaining);
        }
    };
    try {
        const mcpFile = manifest.files.find(file => file.kind === 'mcp-config');
        const mcpNow = mcpFile ? readBytesOrNull(mcpFile.path) : null;
        const mcpHash = mcpNow ? sha256Text(mcpNow) : null;
        const mcpFileUnchanged = mcpFile !== undefined && mcpHash === mcpFile.sha256After;
        for (const file of manifest.files) {
            if (file.kind === 'mcp-config') {
                // Unchanged: the whole file is restored, and so are its servers. Changed: its servers are checked one by one below.
                if (mcpFileUnchanged) {
                    restoreFile(file, stateDir, result);
                    for (const server of manifest.servers.filter(item => item.scope === 'project'))
                        settledServers.add(serverKey(server));
                    settledFiles.add(file.path);
                }
                continue;
            }
            const now = readBytesOrNull(file.path);
            const hash = now ? sha256Text(now) : null;
            if (hash === file.sha256After) {
                restoreFile(file, stateDir, result);
                settledFiles.add(file.path);
            }
            else if (hash === file.sha256Before) {
                settledFiles.add(file.path);
            }
            else {
                result.refused.push({ target: file.path, name: basename(file.path), reason: 'changed-since-apply' });
            }
        }
        const projectRecords = manifest.servers.filter((server) => server.scope === 'project');
        if (!mcpFileUnchanged && projectRecords.length > 0) {
            rollbackProjectServers(projectRoot, projectRecords, entriesBefore, result, settledServers);
        }
        // A changed .mcp.json leaves the manifest only after its servers are rolled back, so a failure there keeps its record for a retry.
        if (mcpFile && !mcpFileUnchanged) {
            settledFiles.add(mcpFile.path);
        }
        if (userBefore !== null) {
            rollbackUserScope(userRecords, userBefore, manifest.userAfter, join(stateDir, USER_BEFORE_FILE), result, settledServers);
        }
    }
    catch (error) {
        try {
            persistRemaining();
        }
        catch {
            // the original failure is the one to report
        }
        throw error;
    }
    persistRemaining();
    return result;
}
