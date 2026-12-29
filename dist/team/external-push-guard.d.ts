export declare function installExternalPushGuard(options: {
    worktree: string;
    guardDir: string;
    ownBranch?: string;
    inherited: Record<string, string | undefined>;
}): Record<string, string>;
/** The guard of a team worker: none for a Claude worker outside the PR flow, which has only its PreToolUse guard. */
export declare function externalWorkerPushGuardEnv(args: {
    agentType: string;
    cwd: string;
    teamName: string;
    workerName: string;
    worktree: string;
    prFlow: boolean;
    inherited: Record<string, string | undefined>;
}): Record<string, string>;
/**
 * Makes every guard directory under a team state root writable again, so that the root can be removed.
 * Call it before removing a team state root that may hold guard directories.
 */
export declare function unlockExternalPushGuards(teamStateRootDir: string): void;
/**
 * Removes a team state root, or a detached copy of one. Every removal of a team state root goes through here,
 * because a guard directory inside it is read-only and must be unlocked before its files can be removed.
 * `removeTree` replaces the plain removal (tests inject one).
 */
export declare function removeTeamStateTree(path: string, removeTree?: (path: string) => Promise<void> | void): Promise<void>;
