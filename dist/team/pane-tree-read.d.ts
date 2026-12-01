import type { MailboxNotificationTarget } from "./mailbox-notification-guard.js";
import type { PaneProcessTree, WorkerPaneOwnership } from "./tmux-session.js";
import type { TmuxServerIdentity } from "./types.js";
/** The two tmux session functions the read needs, passed by the caller so that this module does not import the one that uses it. */
export interface PaneTreeReadOps {
    verifyTeamTargetOwnership: (target: MailboxNotificationTarget) => Promise<{
        kind: string;
    }>;
    capturePaneProcessTree: (identity: TmuxServerIdentity, paneId: string) => Promise<PaneProcessTree | null>;
}
/**
 * The read of a worker pane's process tree (OMC_TEAM_KILL_PANE_TREE) that a cleanup takes before it ends the pane's provider, for the
 * signal that follows. It stands behind what the kill of the pane (`killOwnedWorkerPane`) requires before it acts: not the pane of the
 * leader, not a reserved one, and a pane that shows, at the time of the read, to be a pane of the provider target the team recorded for
 * it, both before and after the tree is read. A pane that has left that target (and may have been repurposed since) is not read, so its processes are not signalled before the
 * kill refuses the pane. Returns null when the pane is refused, as `capturePaneProcessTree` does when it reads nothing.
 */
export declare function capturePaneProcessTreeOfWorkerPane(ownership: WorkerPaneOwnership | null | undefined, ops: PaneTreeReadOps): Promise<PaneProcessTree | null>;
/** The tree as JSON data (a Map has none), the form in which a fenced capture is persisted with the retirement record of a launch attempt. */
export declare function serializePaneTree(tree: PaneProcessTree): {
    panePid: number;
    pids: number[];
    startIdentities: Array<[number, string | null]>;
};
/** The tree a persisted capture holds, or null when the value is not one: a tree that does not validate is never signalled. */
export declare function revivePaneTree(value: unknown): PaneProcessTree | null;
/** The trees a persisted capture holds: the ones that validate (a tree that does not is never signalled), none for anything that is not a list. */
export declare function revivePaneTrees(value: unknown): PaneProcessTree[];
/** The trees of the list that are not null, each one once (two reads of the same tree are signalled once). */
export declare function uniquePaneTrees(list: ReadonlyArray<PaneProcessTree | null | undefined>): PaneProcessTree[];
/**
 * The read of a cleanup at the launch fence, for `retireAndCleanupCurrentWorkerLaunchAttempt`. `persisted` is the capture an earlier run
 * (or the caller, before it asked the worker to exit) persisted: it is kept, since the provider may be gone by now and a read taken after
 * that misses the descendants that left its process group, and the pane is read again all the same, since the provider may still be live
 * (a termination that failed) and have started descendants since. `trees` are the ones to signal at the fence: the persisted ones (but those
 * the caller signals itself, being in `earlier`) and the new read. `record` is what replaces the persisted capture: those together with `earlier`, the trees the caller read before the fence and
 * signals itself on this run (a worker that exited since then leaves them as the only identities there are, and a retry cannot read them
 * again); undefined when that adds nothing to what is persisted.
 */
export declare function readFencedPaneTree(ownership: WorkerPaneOwnership | null | undefined, ops: PaneTreeReadOps, persisted?: unknown, earlier?: ReadonlyArray<PaneProcessTree | null | undefined>): Promise<{
    trees: PaneProcessTree[];
    record: ReturnType<typeof serializePaneTree>[] | undefined;
}>;
//# sourceMappingURL=pane-tree-read.d.ts.map