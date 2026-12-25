/**
 * Chat commands for named tasks: /sessions, /session new|use|close|current|cancel, and /approve, /deny for the
 * selected task or an explicit task name. The reply listener runs them for a message that a chat route covers. Pane
 * work (launching, interrupting, reading approvals, checking that a task's pane is still there) is injected, so the
 * command logic is tested without tmux.
 */

import { tmuxExec } from "../cli/tmux-utils.js";
import {
  activeTasks,
  addChatTask,
  assertCanAddChatTask,
  ChatTaskError,
  closeChatTask,
  findChatTaskRecord,
  readChatTasks,
  selectChatTask,
  selectedChatTask,
  updateChatTasks,
  type ChatTask,
  type ChatTaskKey,
  type ChatTaskRecord,
  type TaskPaneState,
} from "./chat-tasks.js";
import type { SessionMapping } from "./session-registry.js";

type ApprovalRef = NonNullable<SessionMapping["approvalRef"]>;

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const USAGE =
  "Usage: /sessions, /session new <name> [--worktree], /session use <name>, /session close [name], " +
  "/session current, /session cancel, /approve [name], /deny [name]";

export type SessionCommand =
  | { kind: "sessions" }
  | { kind: "new"; name: string; worktree: boolean }
  | { kind: "use"; name: string }
  | { kind: "close"; name?: string }
  | { kind: "current" }
  | { kind: "cancel" }
  | { kind: "decide"; decision: "approve" | "deny"; name?: string }
  | { kind: "usage" };

/**
 * Reads a chat text as a task command. Returns null for an ordinary message, and `usage` for a text that starts like a
 * command but does not parse, so the user gets the usage line instead of the message going to a pane.
 */
export function parseSessionCommand(text: string): SessionCommand | null {
  const words = text.trim().split(/\s+/);
  // Telegram sends a command in a group with the bot name attached, as /sessions@my_bot.
  words[0] = words[0].replace(/^(\/\w+)@\w+$/, "$1");
  const [head] = words;
  if (head === "/sessions") return words.length === 1 ? { kind: "sessions" } : { kind: "usage" };
  if (head === "/approve" || head === "/deny") {
    const decision = head === "/approve" ? "approve" : "deny";
    if (words.length === 1) return { kind: "decide", decision };
    if (words.length === 2 && NAME_PATTERN.test(words[1])) return { kind: "decide", decision, name: words[1] };
    return { kind: "usage" };
  }
  if (head !== "/session") return null;

  const [, verb, ...rest] = words;
  switch (verb) {
    case "new": {
      const worktree = rest.length === 2 && rest[1] === "--worktree";
      if ((rest.length === 1 || worktree) && NAME_PATTERN.test(rest[0])) {
        return { kind: "new", name: rest[0], worktree };
      }
      return { kind: "usage" };
    }
    case "use":
      return rest.length === 1 && NAME_PATTERN.test(rest[0]) ? { kind: "use", name: rest[0] } : { kind: "usage" };
    case "close":
      if (rest.length === 0) return { kind: "close" };
      return rest.length === 1 && NAME_PATTERN.test(rest[0]) ? { kind: "close", name: rest[0] } : { kind: "usage" };
    case "current":
      return rest.length === 0 ? { kind: "current" } : { kind: "usage" };
    case "cancel":
      return rest.length === 0 ? { kind: "cancel" } : { kind: "usage" };
    default:
      return { kind: "usage" };
  }
}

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
  launch(request: { name: string; worktree: boolean; cwd: string }): Promise<StartedPane>;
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
export async function launchChatTask(request: { name: string; worktree: boolean; cwd: string }): Promise<StartedPane> {
  let cwd = request.cwd;
  let worktree: string | undefined;
  if (request.worktree) {
    const { teleportCommand } = await import("../cli/commands/teleport.js");
    const result = await teleportCommand(request.name, { worktree: true, json: true, cwd: request.cwd });
    if (!result.success || !result.worktreePath) {
      throw new Error(result.error ?? "the worktree was not created");
    }
    cwd = result.worktreePath;
    worktree = result.worktreePath;
  }
  const listed = tmuxExec(
    ["new-window", "-d", "-P", "-F", "#{pid}:#{start_time} #{pane_id}", "-n", request.name, "-c", cwd, "omc launch"],
    { stripTmux: true, timeout: 5000 },
  ).trim();
  const match = listed.match(/^(\d+:\d+) (%\d+)$/);
  if (!match) throw new Error("tmux did not return a pane id and server identity");
  return { paneId: match[2], server: match[1], worktree };
}

function errorText(error: unknown): string {
  if (error instanceof ChatTaskError) return error.message;
  return `Command failed: ${error instanceof Error ? error.message : String(error)}`;
}

const NO_TASK_SELECTED = "No task selected (no-task).";

function emptyRecord(key: ChatTaskKey): ChatTaskRecord {
  return { channel: key.channel, chatId: key.chatId, senderId: key.senderId, tasks: [] };
}

/**
 * Refuses a command or a message for a task whose pane is not there any more. A gone task is closed here, so nothing
 * is sent to a pane that is not the task's. Returns the reply for the sender, or null when the task's pane is live.
 */
export function refuseDeadTask(
  task: ChatTask,
  sender: ChatTaskKey,
  deps: Pick<SessionCommandDeps, "storePath" | "taskPane">,
): string | null {
  const state = deps.taskPane(task);
  if (state === "live") return null;
  if (state === "unknown") {
    return `Could not check task ${task.name}: tmux cannot be read. Nothing was sent; try again.`;
  }
  updateChatTasks(
    sender,
    (record) => {
      if (activeTasks(record).some((candidate) => candidate.name === task.name)) closeChatTask(record, task.name);
    },
    deps.storePath,
  );
  return `Task ${task.name} has ended: its tmux pane is gone. Nothing was sent. Start it again with /session new ${task.name}.`;
}

/** Runs one command for one sender and returns the text to send back to the chat. `routePaneId` is the route's pane. */
export async function runSessionCommand(
  command: SessionCommand,
  sender: ChatTaskKey,
  routePaneId: string | null,
  deps: SessionCommandDeps,
): Promise<string> {
  const path = deps.storePath;
  const recordNow = (): ChatTaskRecord | undefined => findChatTaskRecord(readChatTasks(path), sender);

  try {
    switch (command.kind) {
      case "usage":
        return USAGE;

      case "sessions": {
        const record = recordNow();
        const tasks = record ? activeTasks(record) : [];
        if (tasks.length === 0) return "No tasks. Start one with /session new <name>.";
        return tasks
          .map((task) => `${task.name === record?.selected ? "*" : " "} ${task.name} (${task.paneId})`)
          .join("\n");
      }

      case "new": {
        // teleport reads a bare number as a PR or issue reference, so such a name cannot name a worktree branch.
        if (command.worktree && /^\d+$/.test(command.name)) {
          return `Task name ${command.name} is only digits, which teleport reads as a PR or issue number. Use a name with a letter.`;
        }
        assertCanAddChatTask(recordNow(), command.name);
        // The new task starts in the project of the pane the route names; without that pane there is no project to start in.
        if (routePaneId === null) return "This chat has no running session, so there is no project to start a task in.";
        const cwd = deps.projectDir(routePaneId);
        const started = await deps.launch({ name: command.name, worktree: command.worktree, cwd });
        try {
          updateChatTasks(
            sender,
            (record) => {
              addChatTask(record, {
                name: command.name,
                paneId: started.paneId,
                server: started.server,
                worktree: started.worktree,
                state: "active",
              });
              selectChatTask(record, command.name);
            },
            path,
          );
        } catch (error) {
          // The pane is running but no record names it: close it, so no task runs unseen from the chat.
          deps.discardPane(started.paneId);
          throw error;
        }
        return `Started task ${command.name} in ${started.paneId}, in ${started.worktree ?? cwd}. It is now the selected task.`;
      }

      case "use":
        updateChatTasks(sender, (record) => selectChatTask(record, command.name), path);
        return `Selected task ${command.name}.`;

      case "close": {
        const name = command.name ?? selectedChatTask(recordNow())?.name;
        if (name === undefined) return NO_TASK_SELECTED;
        updateChatTasks(sender, (record) => closeChatTask(record, name), path);
        return `Closed task ${name}. Its pane keeps running; chat messages no longer go to it.`;
      }

      case "current": {
        const selected = selectedChatTask(recordNow());
        return selected ? `Selected task: ${selected.name} (${selected.paneId}).` : NO_TASK_SELECTED;
      }

      case "cancel": {
        const selected = selectedChatTask(recordNow());
        if (!selected) return NO_TASK_SELECTED;
        const refusal = refuseDeadTask(selected, sender, deps);
        if (refusal !== null) return refusal;
        const sent = await deps.interrupt(selected.paneId);
        return sent ? `Interrupt sent to task ${selected.name}.` : `Could not interrupt task ${selected.name}.`;
      }

      case "decide": {
        const record = recordNow();
        const task = command.name === undefined
          ? selectedChatTask(record)
          : activeTasks(record ?? emptyRecord(sender)).find((candidate) => candidate.name === command.name);
        if (!task) {
          return command.name === undefined
            ? NO_TASK_SELECTED
            : `No such task (no-such-task): ${command.name}.`;
        }
        const refusal = refuseDeadTask(task, sender, deps);
        if (refusal !== null) return refusal;
        const ref = deps.pendingApproval(task.paneId);
        if (!ref) return `Task ${task.name} has no pending approval.`;
        const recorded = deps.decide(ref, command.decision, sender.channel);
        return recorded
          ? `Approval ${recorded} for task ${task.name}.`
          : `The approval for task ${task.name} is stale and was not recorded.`;
      }
    }
  } catch (error) {
    return errorText(error);
  }
}
