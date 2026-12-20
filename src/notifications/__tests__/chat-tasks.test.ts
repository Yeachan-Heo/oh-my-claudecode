import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  activeTasks,
  addChatTask,
  ChatTaskError,
  CHAT_TASK_LIMIT,
  closeChatTask,
  readChatTasks,
  selectChatTask,
  selectedChatTask,
  taskSourceLabel,
  updateChatTasks,
  writeChatTasks,
  type ChatTaskKey,
} from "../chat-tasks.js";

const KEY: ChatTaskKey = { channel: "telegram", chatId: "123", senderId: "42" };

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chat-tasks-"));
  path = join(dir, "chat-tasks.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function codeOf(run: () => void): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof ChatTaskError ? error.code : "other";
  }
  return undefined;
}

function newTask(name: string, sessionId?: string) {
  return updateChatTasks(KEY, (record) => {
    addChatTask(record, { name, paneId: `%${name}`, sessionId, state: "active" });
  }, path);
}

describe("chat task store", () => {
  it("refuses the ninth active task with limit-8 and keeps the eight", () => {
    expect(CHAT_TASK_LIMIT).toBe(8);
    for (let i = 1; i <= 8; i++) newTask(`t${i}`);

    let error: unknown;
    try {
      newTask("t9");
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(ChatTaskError);
    expect((error as ChatTaskError).code).toBe("limit-8");
    const record = readChatTasks(path).records[0];
    expect(activeTasks(record)).toHaveLength(8);
    expect(record.tasks.some((task) => task.name === "t9")).toBe(false);
  });

  it("closing a task takes it out of the active list and keeps its sessionId", () => {
    newTask("a", "sess-a");

    updateChatTasks(KEY, (record) => closeChatTask(record, "a"), path);

    const record = readChatTasks(path).records[0];
    expect(activeTasks(record)).toHaveLength(0);
    expect(record.tasks).toEqual([
      expect.objectContaining({ name: "a", state: "closed", sessionId: "sess-a" }),
    ]);
  });

  it("closing a task without a known sessionId stores the one the caller resolved", () => {
    newTask("a");

    updateChatTasks(KEY, (record) => closeChatTask(record, "a", "sess-late"), path);

    expect(readChatTasks(path).records[0].tasks[0].sessionId).toBe("sess-late");
  });

  it("writes version 1 with a 0600 file and leaves no temporary file behind", () => {
    newTask("a");

    const file = readChatTasks(path);
    expect(file.version).toBe(1);
    expect(file.records[0]).toEqual(
      expect.objectContaining({ channel: "telegram", chatId: "123", senderId: "42" }),
    );
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["chat-tasks.json"]);
  });

  it("refuses a name that an active task holds, and reuses the name of a closed task", () => {
    newTask("a");
    expect(codeOf(() => newTask("a"))).toBe("name-taken");

    updateChatTasks(KEY, (record) => closeChatTask(record, "a"), path);
    newTask("a");

    const tasks = readChatTasks(path).records[0].tasks;
    expect(tasks.filter((task) => task.name === "a")).toEqual([
      expect.objectContaining({ state: "active" }),
    ]);
  });

  it("selects only an active task, and a closed selection is cleared", () => {
    newTask("a");
    newTask("b");

    expect(codeOf(() => updateChatTasks(KEY, (record) => selectChatTask(record, "zz"), path))).toBe(
      "no-such-task",
    );

    updateChatTasks(KEY, (record) => selectChatTask(record, "a"), path);
    expect(selectedChatTask(readChatTasks(path).records[0])?.name).toBe("a");

    updateChatTasks(KEY, (record) => closeChatTask(record, "a"), path);
    expect(readChatTasks(path).records[0].selected).toBeUndefined();
  });

  it("reads a missing file as an empty version 1 file", () => {
    expect(readChatTasks(path)).toEqual({ version: 1, records: [] });
  });

  it("refuses a file with another version instead of guessing its shape", () => {
    writeFileSync(path, JSON.stringify({ version: 2, records: [] }));
    expect(() => readChatTasks(path)).toThrow(/version/);
  });

  it("round-trips a file written with writeChatTasks", () => {
    writeChatTasks({ version: 1, records: [] }, path);
    expect(readChatTasks(path)).toEqual({ version: 1, records: [] });
  });
});

describe("taskSourceLabel", () => {
  it("labels nothing when the sender has one active task", () => {
    newTask("a");
    expect(taskSourceLabel("telegram", "123", "%a", path)).toBe("");
  });

  it("labels the result of a task with its name when the sender has two active tasks", () => {
    newTask("a");
    newTask("b");
    expect(taskSourceLabel("telegram", "123", "%a", path)).toBe("[a] ");
    expect(taskSourceLabel("telegram", "123", "%b", path)).toBe("[b] ");
  });

  it("labels nothing for a pane that is no active task, or for another chat", () => {
    newTask("a");
    newTask("b");
    expect(taskSourceLabel("telegram", "123", "%zz", path)).toBe("");
    expect(taskSourceLabel("telegram", "999", "%a", path)).toBe("");
    expect(taskSourceLabel("telegram", "123", undefined, path)).toBe("");
  });
});
