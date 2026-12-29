/**
 * Chat commands for named tasks: /sessions, /session new|use|close|current|cancel, and /approve, /deny for the
 * selected task or an explicit task name. The reply listener runs them for a message that a chat route covers. Pane
 * work (launching, interrupting, reading approvals, checking that a task's pane is still there) is injected, so the
 * command logic is tested without tmux.
 */
import { type ChatTask, type ChatTaskKey, type TaskPaneState } from "./chat-tasks.js";
import type { SessionMapping } from "./session-registry.js";
type ApprovalRef = NonNullable<SessionMapping["approvalRef"]>;
export type SessionCommand = {
    kind: "sessions";
} | {
    kind: "new";
    name: string;
    worktree: boolean;
} | {
    kind: "use";
    name: string;
} | {
    kind: "close";
    name?: string;
} | {
    kind: "current";
} | {
    kind: "cancel";
} | {
    kind: "decide";
    decision: "approve" | "deny";
    name?: string;
} | {
    kind: "usage";
};
/**
 * Reads a chat text as a task command. Returns null for an ordinary message, and `usage` for a text that starts like a
 * command but does not parse, so the user gets the usage line instead of the message going to a pane.
 */
export declare function parseSessionCommand(text: string): SessionCommand | null;
/** A session started in a new pane: its id, the tmux server it runs on, and the worktree when one was made. */
export interface StartedPane {
    paneId: string;
    server: string;
    worktree?: string;
}
/** What the command needs from the outside: the store path, the pane work and the approval gate. */
export interface SessionCommandDeps {
    storePath: string;
    /** The directory a pane runs in. A task started from that pane begins there. */
    projectDir(paneId: string): string;
    /** Starts a session in a new pane in `cwd`. With `worktree` the task first gets its own git worktree. */
    launch(request: {
        name: string;
        worktree: boolean;
        cwd: string;
    }): Promise<StartedPane>;
    /** Whether the pane of a task is still the one the task was started in. */
    taskPane(task: ChatTask): TaskPaneState;
    /** Sends the interrupt (Escape) to a pane. */
    interrupt(paneId: string): Promise<boolean>;
    /** The approval gate waiting on a pane, if any. */
    pendingApproval(paneId: string): ApprovalRef | null;
    /** Records the decision on the gate. Returns the decision recorded, or null when the gate is stale. */
    decide(ref: ApprovalRef, decision: "approve" | "deny", channel: string): "approved" | "denied" | null;
    /** Closes a pane that was started but could not be recorded in the task store. */
    discardPane(paneId: string): void;
}
/**
 * Starts a session for a task in a new tmux window running `omc launch`, in `request.cwd`. With `worktree` the task
 * first gets its own git worktree through `teleport`, read from `request.cwd`, and the window opens in it. The window
 * is identified by its pane id and the tmux server's pid and start time, which tell it apart after a server restart.
 */
export declare function launchChatTask(request: {
    name: string;
    worktree: boolean;
    cwd: string;
}): Promise<StartedPane>;
/**
 * Refuses a command or a message for a task whose pane is not there any more. A gone task is closed here, so nothing
 * is sent to a pane that is not the task's. Returns the reply for the sender, or null when the task's pane is live.
 */
export declare function refuseDeadTask(task: ChatTask, sender: ChatTaskKey, deps: Pick<SessionCommandDeps, "storePath" | "taskPane">): string | null;
/** Runs one command for one sender and returns the text to send back to the chat. `routePaneId` is the route's pane. */
export declare function runSessionCommand(command: SessionCommand, sender: ChatTaskKey, routePaneId: string | null, deps: SessionCommandDeps): Promise<string>;
export {};
