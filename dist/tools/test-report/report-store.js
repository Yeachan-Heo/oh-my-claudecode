/**
 * @license
 * Ported from integrations/test-failure-explorer/src/report-store.ts of qwen-code (Copyright 2026 Qwen Team,
 * Apache-2.0). Snapshots live in test-reports under the OMC state root (getOmcRoot); the cache keeps the bytes of a report, the
 * checksum of the snapshot and the publication is atomic and never replaces an existing snapshot.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileIdentityOf, sameFileIdentity } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { ADAPTER, ExplorerError, MAX_SNAPSHOT_BYTES, MAX_SOURCE_BYTES, reportSnapshotSchema, } from './contracts.js';
import { parseVitestReport } from './vitest-report.js';
const reportIdPattern = /^r1_[0-9a-f]{64}$/;
function digest(value) {
    return createHash('sha256').update(value).digest('hex');
}
function inside(root, path) {
    const tail = relative(root, path);
    return tail !== '' && !isAbsolute(tail) && tail !== '..' && !tail.startsWith(`..${sep}`);
}
function checksum(snapshot) {
    const { snapshotChecksum: _checksum, ...body } = snapshot;
    return digest(JSON.stringify(body));
}
function isCode(error, code) {
    return error instanceof Error && 'code' in error && error.code === code;
}
/** Counts the bytes of the snapshot's JSON without building it, so an oversized report is refused before it is written. */
function checkSnapshotSize(snapshot) {
    let bytes = 0;
    const add = (count) => {
        bytes += count;
        if (bytes > MAX_SNAPSHOT_BYTES) {
            throw new ExplorerError('REPORT_TOO_LARGE', 'Normalized snapshot exceeds the byte limit.');
        }
    };
    const visit = (value) => {
        if (Array.isArray(value)) {
            add(2 + Math.max(0, value.length - 1));
            for (const entry of value)
                visit(entry);
        }
        else if (value !== null && typeof value === 'object') {
            const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
            add(2 + Math.max(0, entries.length - 1));
            for (const [key, entry] of entries) {
                add(Buffer.byteLength(JSON.stringify(key)) + 1);
                visit(entry);
            }
        }
        else {
            add(Buffer.byteLength(JSON.stringify(value)));
        }
    };
    visit(snapshot);
}
async function readBounded(path, max, checkCtime = true) {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
        const before = await file.stat({ bigint: true });
        if (!before.isFile())
            throw new ExplorerError('INVALID_REPORT', 'Expected a regular JSON file.');
        if (before.size > max)
            throw new ExplorerError('REPORT_TOO_LARGE', 'File exceeds the byte limit.');
        const chunks = [];
        let size = 0;
        while (size <= max) {
            const chunk = Buffer.alloc(Math.min(64 * 1024, max + 1 - size));
            const { bytesRead } = await file.read(chunk);
            if (bytesRead === 0)
                break;
            size += bytesRead;
            if (size > max)
                throw new ExplorerError('REPORT_TOO_LARGE', 'File exceeds the byte limit.');
            chunks.push(chunk.subarray(0, bytesRead));
        }
        const after = await file.stat({ bigint: true });
        const current = await lstat(path, { bigint: true });
        if (BigInt(size) !== before.size ||
            after.size !== before.size ||
            after.mtimeMs !== before.mtimeMs ||
            (checkCtime && after.ctimeMs !== before.ctimeMs) ||
            !sameFileIdentity(fileIdentityOf(before), fileIdentityOf(current)) ||
            current.isSymbolicLink()) {
            throw new ExplorerError('INVALID_REPORT', 'File changed during reading; import it again when writing has finished.');
        }
        return Buffer.concat(chunks, size);
    }
    finally {
        await file.close();
    }
}
function parseJson(bytes) {
    try {
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    }
    catch {
        throw new ExplorerError('INVALID_REPORT', 'Expected complete UTF-8 JSON.');
    }
}
export class TestReportStore {
    workspaceRoot;
    constructor(workspaceRoot) {
        this.workspaceRoot = workspaceRoot;
    }
    /** @param root The project root; it must be an existing directory. */
    static async create(root) {
        try {
            const canonical = await realpath(root);
            if (!(await lstat(canonical)).isDirectory())
                throw new Error('Not a directory');
            return new TestReportStore(canonical);
        }
        catch {
            throw new ExplorerError('PATH_OUTSIDE_WORKSPACE', 'The project root is not an accessible directory.');
        }
    }
    id(relativePath, sourceHash) {
        return `r1_${digest(JSON.stringify([1, ADAPTER, this.workspaceRoot, relativePath, sourceHash]))}`;
    }
    /**
     * The snapshot directory under OMC's state root (getOmcRoot). Where the state root is inside the project, the root and
     * the cache directory must be real directories, so a link cannot send snapshots out of the project.
     */
    async cacheDirectory(create) {
        const omcRoot = getOmcRoot(this.workspaceRoot);
        const directory = join(omcRoot, 'test-reports');
        const checked = inside(this.workspaceRoot, omcRoot) ? [omcRoot, directory] : [directory];
        for (const path of checked) {
            const stat = await lstat(path).catch((error) => {
                if (isCode(error, 'ENOENT'))
                    return null;
                throw error;
            });
            if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) {
                throw new ExplorerError('PATH_OUTSIDE_WORKSPACE', 'The report cache must be real directories, not symlinks.');
            }
        }
        if (create)
            await mkdir(directory, { recursive: true, mode: 0o700 });
        return directory;
    }
    async load(reportId) {
        if (!reportIdPattern.test(reportId))
            throw new ExplorerError('INVALID_QUERY', 'Invalid reportId.');
        try {
            const directory = await this.cacheDirectory(false);
            const snapshot = reportSnapshotSchema.parse(parseJson(
            // Removing the publication hard link changes ctime, not bytes.
            await readBounded(join(directory, `${reportId}.json`), MAX_SNAPSHOT_BYTES, false)));
            if (snapshot.reportId !== reportId ||
                this.id(snapshot.source.relativePath, snapshot.source.sha256) !== reportId ||
                checksum(snapshot) !== snapshot.snapshotChecksum) {
                throw new Error('Snapshot integrity mismatch');
            }
            return snapshot;
        }
        catch (error) {
            if (error instanceof ExplorerError && error.code === 'PATH_OUTSIDE_WORKSPACE')
                throw error;
            throw new ExplorerError('REPORT_UNAVAILABLE', 'Report snapshot is missing or corrupt. Import the source report again.');
        }
    }
    async importReport(relativePath) {
        if (typeof relativePath !== 'string' ||
            !relativePath ||
            isAbsolute(relativePath) ||
            relativePath.split(/[\\/]/).includes('..') ||
            extname(relativePath).toLowerCase() !== '.json') {
            throw new ExplorerError('PATH_OUTSIDE_WORKSPACE', 'Provide a project-relative .json path without traversal.');
        }
        let sourcePath;
        try {
            sourcePath = await realpath(resolve(this.workspaceRoot, relativePath));
        }
        catch {
            throw new ExplorerError('INVALID_REPORT', 'Source report is not accessible.');
        }
        if (!inside(this.workspaceRoot, sourcePath)) {
            throw new ExplorerError('PATH_OUTSIDE_WORKSPACE', 'Source report resolves outside this project.');
        }
        const normalizedPath = relative(this.workspaceRoot, sourcePath).split(sep).join('/');
        let bytes;
        try {
            bytes = await readBounded(sourcePath, MAX_SOURCE_BYTES);
            if ((await realpath(sourcePath)) !== sourcePath) {
                throw new ExplorerError('PATH_OUTSIDE_WORKSPACE', 'Source path changed during reading.');
            }
        }
        catch (error) {
            if (error instanceof ExplorerError)
                throw error;
            throw new ExplorerError('INVALID_REPORT', 'Could not read a regular source report.');
        }
        const normalized = parseVitestReport(parseJson(bytes));
        const sourceHash = digest(bytes);
        const reportId = this.id(normalizedPath, sourceHash);
        const snapshot = reportSnapshotSchema.parse({
            ...normalized,
            schemaVersion: 1,
            reportId,
            source: {
                relativePath: normalizedPath,
                sha256: sourceHash,
                bytes: bytes.length,
            },
            importedAt: new Date().toISOString(),
            snapshotChecksum: '0'.repeat(64),
        });
        checkSnapshotSize(snapshot);
        snapshot.snapshotChecksum = checksum(snapshot);
        const serialized = JSON.stringify(snapshot);
        let temporary;
        try {
            const directory = await this.cacheDirectory(true);
            const target = join(directory, `${reportId}.json`);
            try {
                await lstat(target);
                // A snapshot with this id exists: it is returned, or refused when it is corrupt. It is never replaced, so a
                // corrupt one has to be deleted by hand; the error names the file to say so.
                return await this.load(reportId).catch((loadError) => {
                    if (loadError instanceof ExplorerError && loadError.code === 'REPORT_UNAVAILABLE') {
                        throw new ExplorerError('REPORT_UNAVAILABLE', `Corrupt snapshot ${target} is kept. ` +
                            'Delete that file, then import the source report again.');
                    }
                    throw loadError;
                });
            }
            catch (error) {
                if (!isCode(error, 'ENOENT'))
                    throw error;
            }
            temporary = join(directory, `.import-${randomUUID()}.tmp`);
            const handle = await open(temporary, 'wx', 0o600);
            try {
                await handle.writeFile(serialized, 'utf8');
                await handle.sync();
            }
            finally {
                await handle.close();
            }
            try {
                // link publishes a complete file without replacing a concurrent import.
                await link(temporary, target);
            }
            catch (error) {
                if (!isCode(error, 'EEXIST'))
                    throw error;
            }
            return await this.load(reportId);
        }
        catch (error) {
            if (error instanceof ExplorerError)
                throw error;
            throw new ExplorerError('STORAGE_ERROR', 'Could not persist the report snapshot. Check the project cache directory.');
        }
        finally {
            if (temporary)
                await unlink(temporary).catch(() => undefined);
        }
    }
}
