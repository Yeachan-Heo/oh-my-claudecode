/**
 * Named chat tasks (OMC_CHAT_SESSIONS=1). One sender in one routed chat keeps up to CHAT_TASK_LIMIT named tasks, each
 * a tmux pane running a session. The file is version 1 JSON in the global state root and is replaced atomically, so
 * a reader never sees a half-written file. A closed task stays in the file with state closed.
 */
import type { ReplyRoute } from "./types.js";
export declare const CHAT_TASK_LIMIT = 8;
/** Whether named chat tasks are on. Off unless OMC_CHAT_SESSIONS is "1". */
export declare function chatSessionsEnabled(): boolean;
export type ChatTaskChannel = ReplyRoute["platform"];
export interface ChatTask {
    name: string;
    paneId: string;
    /** tmux server identity, "pid:start_time". A pane id repeats after the server restarts, so a pane is its id and this. */
    server: string;
    worktree?: string;
    state: "active" | "closed";
}
/** The sender in the chat that owns a set of tasks. */
export interface ChatTaskKey {
    channel: ChatTaskChannel;
    chatId: string;
    senderId: string;
}
export interface ChatTaskRecord extends ChatTaskKey {
    tasks: ChatTask[];
    /** Name of the active task that receives the messages without a reply */
    selected?: string;
}
export interface ChatTaskFile {
    version: 1;
    records: ChatTaskRecord[];
}
export type ChatTaskErrorCode = "limit-8" | "name-taken" | "no-such-task";
/** A task operation refused for a reason the user can act on. */
export declare class ChatTaskError extends Error {
    readonly code: ChatTaskErrorCode;
    constructor(code: ChatTaskErrorCode, detail: string);
}
export declare function chatTasksPath(): string;
export declare function readChatTasks(path?: string): ChatTaskFile;
/** Writes the whole file to a temporary sibling and renames it into place. The file is readable by its owner only. */
export declare function writeChatTasks(file: ChatTaskFile, path?: string): void;
export declare function findChatTaskRecord(file: ChatTaskFile, key: ChatTaskKey): ChatTaskRecord | undefined;
/**
 * Runs one change on the record of a sender, creating the record when it is new, and writes the file. A change that
 * throws writes nothing.
 */
export declare function updateChatTasks<T>(key: ChatTaskKey, change: (record: ChatTaskRecord) => T, path?: string): T;
export declare function activeTasks(record: ChatTaskRecord): ChatTask[];
export declare function selectedChatTask(record: ChatTaskRecord | undefined): ChatTask | undefined;
/** Throws when a task of this name cannot be added: the name is active, or the record already has the limit. */
export declare function assertCanAddChatTask(record: ChatTaskRecord | undefined, name: string): void;
/** Adds an active task. A closed task with the same name is replaced: its name is free again. */
export declare function addChatTask(record: ChatTaskRecord, task: ChatTask): void;
export declare function selectChatTask(record: ChatTaskRecord, name: string): void;
/** Takes a task out of the active list. Closing the selected task clears the selection. */
export declare function closeChatTask(record: ChatTaskRecord, name: string): ChatTask;
/** Where a task's pane is now: live, gone (its server or its pane is not there any more), or unknown (tmux cannot be read). */
export type TaskPaneState = "live" | "gone" | "unknown";
/**
 * The "[name] " prefix of an outgoing result sent to one chat, or "" when the result needs no label. The label is
 * added only when the sender has more than one active task, so a single task keeps the plain text.
 */
export declare function taskSourceLabel(channel: ChatTaskChannel, chatId: string, paneId: string | undefined, path?: string): string;
