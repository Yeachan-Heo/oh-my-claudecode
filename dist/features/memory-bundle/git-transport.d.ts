export interface MemoryGitSyncOptions {
    projectRoot: string;
    /** A remote name of the project, or an address. */
    remote: string;
    /** Approves the first push and the import of the new or changed devices, skills and directives this run lists. */
    yes?: boolean;
    /** Allows an address that is a remote of the project. */
    allowProjectRemote?: boolean;
    /** Allows an address that is public, not confirmed private on GitHub, or not on GitHub. */
    allowNonPrivate?: boolean;
    now?: Date;
}
export interface MemoryGitSyncReport {
    /** 0 done, 1 error, 2 rejected bundle, 3 approval needed. */
    code: 0 | 1 | 2 | 3;
    /** What happened, one line each. Credentials in an address are removed. */
    messages: string[];
    /** Devices and elements held by this run, for the user to approve with `yes`. */
    held: string[];
    /** The held lines this run approved with `yes`. */
    approved: string[];
    /** Device folders the import or the tree check refused, with the reason. */
    rejected: Array<{
        device: string;
        reason: string;
    }>;
    /** The files of a first push that waits for `yes`. */
    files: string[];
    /** Whether this run pushed a new commit. */
    pushed: boolean;
}
export interface MemorySyncStatus {
    /** The sync repository. */
    repo: string;
    initialised: boolean;
    /** The commit of the local sync branch, or null. */
    head: string | null;
    /** The devices with approved skills and directives, by device id. */
    approvedDevices: string[];
    /** When the last run that did not fail finished, as an ISO time, or null. */
    lastExchange: string | null;
    /** The other devices in the sync checkout, by device id. */
    devices: string[];
    /** Conflict copies kept under `state/memory-sync/conflicts`. */
    conflicts: number;
    /** The lines a sync would hold, as in `held`, from the checkout. */
    held: string[];
    /** Whether the checkout has uncommitted files, or the sync branch is not the commit the last exchange left. Project memory is not compared. */
    unsentChanges: boolean;
}
/** Removes the user and password of an address from text that may be shown. */
export declare function redact(text: string): string;
/**
 * Syncs the memory bundles with a git remote. Returns the code: 0 done, 1 error (nothing of the remote was checked out), 2 a rejected bundle
 * or tree, 3 approval needed (`yes` is missing for a held device or the first push, or a consent flag is missing for the address).
 */
export declare function syncMemoryGit(options: MemoryGitSyncOptions): Promise<MemoryGitSyncReport>;
/** The state of the git sync of a project. Makes no network exchange. */
export declare function memorySyncStatus(projectRoot: string): MemorySyncStatus;
