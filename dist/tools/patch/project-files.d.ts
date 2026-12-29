/**
 * Writes and removes the project files a patch changes. An existing file is replaced with its mode and owner kept
 * (atomicReplaceUserFileSync). A new file is created atomically (atomicWriteFileSync), with `mode` when it is given
 * and with the default mode for new files (0666 less the umask) otherwise.
 *
 * A patch is planned from the files as they were then, so a write made by the patch checks the file against that plan
 * (writePlannedFile, removePlannedFile). The restore of a failed patch uses writeProjectFile and removeProjectFile, which
 * check nothing: they put back bytes the patch itself wrote.
 */
import { type UserFileSnapshot } from '../../lib/atomic-write.js';
export interface PlannedDirectorySnapshot {
    readonly path: string;
    readonly realPath: string;
    readonly dev: bigint;
    readonly ino: bigint;
}
/** A file the plan found absent, anchored to the existing directory that will contain it. */
export interface PlannedAbsentFile {
    readonly absent: true;
    readonly anchor: PlannedDirectorySnapshot;
    readonly parentPath: string;
}
/** A file the plan found present, anchored to the directory that held it. */
export interface PlannedExistingFile extends UserFileSnapshot {
    readonly parent?: PlannedDirectorySnapshot;
}
/** What a plan saw of a file: its identity and mtime, or its absent state anchored to a parent directory. */
export type PlannedFile = PlannedExistingFile | PlannedAbsentFile | null;
/** A file changed after the plan read it. Nothing was written or removed for it. */
export declare class PlannedFileChangedError extends Error {
}
/** Writes `content` to the file at `path`, which is a resolved path inside the project. */
export declare function writeProjectFile(path: string, content: string | Uint8Array, mode?: number): void;
/** Removes the file at `path`; a file that is already gone is not an error. */
export declare function removeProjectFile(path: string): void;
/** Anchors an absent file to its nearest existing ancestor directory, so a later parent swap is refused. */
export declare function snapshotAbsentProjectFile(path: string): PlannedAbsentFile;
/** The validated parent directory snapshot for an existing file path. */
export declare function snapshotParentDirectory(path: string): PlannedDirectorySnapshot;
/** The identity and mtime of the file at `path` now, or its anchored absent state when there is no file. */
export declare function snapshotProjectFile(path: string): PlannedFile;
/** Snapshot the current target without losing the planned directory boundary used by a rollback. */
export declare function snapshotRollbackFile(path: string, planned: PlannedFile): PlannedFile;
export declare function assertDirectorySnapshotUnchanged(path: string, snapshot: PlannedDirectorySnapshot, changed?: () => Error): void;
/**
 * Writes the content a plan computed from the file as the plan saw it. Throws PlannedFileChangedError, with nothing
 * written, when the file has appeared where the plan found none, has gone, or is not the file the plan read.
 */
export declare function writePlannedFile(path: string, content: string | Uint8Array, mode: number | undefined, planned: PlannedFile): void;
/** Removes the file the plan read, if it is still that file. A file changed since the plan is not removed. */
export declare function removePlannedFile(path: string, planned: PlannedFile): void;
