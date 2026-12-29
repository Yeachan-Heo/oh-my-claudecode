/**
 * Named chat tasks (OMC_CHAT_SESSIONS=1). One sender in one routed chat keeps up to CHAT_TASK_LIMIT named tasks, each
 * a tmux pane running a session. The file is version 1 JSON in the global state root and is replaced atomically, so
 * a reader never sees a half-written file. A closed task stays in the file with state closed.
 */
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { getGlobalOmcStateRoot } from "../utils/paths.js";
export const CHAT_TASK_LIMIT = 8;
const FILE_VERSION = 1;
/** Whether named chat tasks are on. Off unless OMC_CHAT_SESSIONS is "1". */
export function chatSessionsEnabled() {
    return process.env.OMC_CHAT_SESSIONS === "1";
}
/** A task operation refused for a reason the user can act on. */
export class ChatTaskError extends Error {
    code;
    constructor(code, detail) {
        super(`${code}: ${detail}`);
        this.code = code;
        this.name = "ChatTaskError";
    }
}
export function chatTasksPath() {
    return join(getGlobalOmcStateRoot(), "chat-tasks.json");
}
export function readChatTasks(path = chatTasksPath()) {
    if (!existsSync(path))
        return { version: FILE_VERSION, records: [] };
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    if (parsed.version !== FILE_VERSION || !Array.isArray(parsed.records)) {
        throw new Error(`chat-tasks file has unsupported version ${String(parsed.version)}`);
    }
    return parsed;
}
/** Writes the whole file to a temporary sibling and renames it into place. The file is readable by its owner only. */
export function writeChatTasks(file, path = chatTasksPath()) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
}
export function findChatTaskRecord(file, key) {
    return file.records.find((record) => record.channel === key.channel && record.chatId === key.chatId && record.senderId === key.senderId);
}
/**
 * Runs one change on the record of a sender, creating the record when it is new, and writes the file. A change that
 * throws writes nothing.
 */
export function updateChatTasks(key, change, path = chatTasksPath()) {
    const file = readChatTasks(path);
    let record = findChatTaskRecord(file, key);
    if (!record) {
        record = { channel: key.channel, chatId: key.chatId, senderId: key.senderId, tasks: [] };
        file.records.push(record);
    }
    const result = change(record);
    writeChatTasks(file, path);
    return result;
}
export function activeTasks(record) {
    return record.tasks.filter((task) => task.state === "active");
}
export function selectedChatTask(record) {
    if (!record || record.selected === undefined)
        return undefined;
    return activeTasks(record).find((task) => task.name === record.selected);
}
/** Throws when a task of this name cannot be added: the name is active, or the record already has the limit. */
export function assertCanAddChatTask(record, name) {
    const active = record ? activeTasks(record) : [];
    if (active.some((task) => task.name === name)) {
        throw new ChatTaskError("name-taken", `task ${name} is already active.`);
    }
    if (active.length >= CHAT_TASK_LIMIT) {
        throw new ChatTaskError("limit-8", `at most ${CHAT_TASK_LIMIT} active tasks; close one first.`);
    }
}
/** Adds an active task. A closed task with the same name is replaced: its name is free again. */
export function addChatTask(record, task) {
    assertCanAddChatTask(record, task.name);
    record.tasks = record.tasks.filter((existing) => existing.name !== task.name);
    record.tasks.push(task);
}
export function selectChatTask(record, name) {
    if (!activeTasks(record).some((task) => task.name === name)) {
        throw new ChatTaskError("no-such-task", `${name}.`);
    }
    record.selected = name;
}
/** Takes a task out of the active list. Closing the selected task clears the selection. */
export function closeChatTask(record, name) {
    const task = activeTasks(record).find((candidate) => candidate.name === name);
    if (!task)
        throw new ChatTaskError("no-such-task", `${name}.`);
    task.state = "closed";
    if (record.selected === name)
        record.selected = undefined;
    return task;
}
/**
 * The "[name] " prefix of an outgoing result sent to one chat, or "" when the result needs no label. The label is
 * added only when the sender has more than one active task, so a single task keeps the plain text.
 */
export function taskSourceLabel(channel, chatId, paneId, path = chatTasksPath()) {
    if (paneId === undefined)
        return "";
    for (const record of readChatTasks(path).records) {
        if (record.channel !== channel || record.chatId !== chatId)
            continue;
        const active = activeTasks(record);
        const task = active.find((candidate) => candidate.paneId === paneId);
        if (task)
            return active.length > 1 ? `[${task.name}] ` : "";
    }
    return "";
}
