/**
 * Group persona for chat adapters: one session per chat (the route key has no sender), every turn of a group chat
 * prefixed with the sender's name, and chat commands. A command is answered without a run. The runs go through a
 * TurnRunner; production runs `claude --print` per chat with headlessTurnRunner.
 *
 * Switches: OMC_CHANNEL_GROUP_PERSONA=1 turns the layer on; OMC_CHANNEL_GROUP_ADMINS lists the logins that may
 * clear the session and schedule sends.
 */

import { mkdirSync } from "fs";
import { dirname, join } from "path";
import {
  appendAudit,
  appendChannelMemory,
  chatDir,
  consumeRun,
  readAudit,
  readChannelMemory,
  readChatState,
  sessionKeyFor,
  writeChatState,
  type ChatState,
} from "./chat-state.js";
import { runHeadlessTurn } from "./headless-runner.js";
import type { InboundMessage } from "./inbound-router.js";
import { redactTokens } from "./redact.js";
import { addChatJob, type ChatJob } from "./channel-cron.js";
import type { ChatAdapter } from "./platforms/registry.js";
import type { NotificationResult } from "./types.js";

/** Turns one chat may run per local day, unless the owner sets otherwise. */
export const DEFAULT_MAX_RUNS_PER_DAY = 50;
const AUDIT_SHOWN = 50;
const CLEAR_CONFIRM_REQUEST = "send /clear confirm";

export function groupPersonaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_CHANNEL_GROUP_PERSONA === "1";
}

/** Logins allowed to clear a session and to schedule sends: a comma list, blanks ignored. */
export function groupAdmins(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.OMC_CHANNEL_GROUP_ADMINS ?? "")
    .split(",")
    .map((login) => login.trim())
    .filter((login) => login !== "");
}

export interface TurnInput {
  /** Names the session of the chat: the same key for every sender of the chat and generation. */
  sessionKey: string;
  /** The text of the turn. A group turn starts with `[<sender>] `. */
  prompt: string;
  /** Text added to the system prompt of the run; empty when there is none. */
  context: string;
}

/** Runs one turn and returns the answer. Throws when the run failed. */
export type TurnRunner = (input: TurnInput) => Promise<string>;

export interface PersonaOptions {
  stateRoot: string;
  adapter: ChatAdapter;
  /** Logins that may run admin commands (`/clear confirm`, `/schedule`). */
  admins: readonly string[];
  maxRunsPerDay: number;
  runTurn: TurnRunner;
  now: () => Date;
}

/**
 * Handles one message of a chat: a command is answered from the chat state, a text is run as a turn and its answer is
 * sent back to the chat. Returns "delivered" when the answer was sent, "dropped" when it was refused or failed.
 */
export async function handleChatMessage(message: InboundMessage, options: PersonaOptions): Promise<"delivered" | "dropped"> {
  const dir = chatDir(options.stateRoot, options.adapter.id, message.chat);
  const now = options.now();
  const who = message.sender || message.senderId;
  const admin = options.admins.includes(message.senderId);
  const text = message.text.trim();
  const state = readChatState(dir);
  const members = withMember(state.members, message.senderId, who);
  if (members !== state.members) {
    state.members = members;
    writeChatState(dir, state);
  }
  // An answer is delivered when it was sent; a refusal or a failure is dropped, whether or not its text was sent.
  const reply = (body: string): Promise<"delivered" | "dropped"> => sendReply(options.adapter, message.chat, body);
  const refuse = async (body: string): Promise<"dropped"> => {
    await sendReply(options.adapter, message.chat, body);
    return "dropped";
  };

  if (text === "/clear") {
    appendAudit(dir, { sender: who, kind: "clear", outcome: "asked", detail: "" }, now);
    return reply(CLEAR_CONFIRM_REQUEST);
  }
  if (text === "/clear confirm") {
    if (!admin) {
      appendAudit(dir, { sender: who, kind: "clear", outcome: "refused", detail: "not an admin" }, now);
      return refuse("not allowed: /clear confirm needs an admin login");
    }
    writeChatState(dir, { ...state, generation: state.generation + 1 });
    appendAudit(dir, { sender: who, kind: "clear", outcome: "confirmed", detail: "" }, now);
    return reply("session cleared");
  }
  if (text === "/who") {
    const names = state.members.map((member) => member.name);
    return reply(names.length > 0 ? names.join(", ") : "no senders yet");
  }
  if (text === "/remember" || text.startsWith("/remember ")) {
    const line = text.slice("/remember".length).trim();
    if (line === "") return refuse("usage: /remember <text>");
    appendChannelMemory(dir, `[${who}] ${line}`);
    return reply("remembered");
  }
  if (text === "/schedule" || text.startsWith("/schedule ")) {
    const args = parseScheduleArgs(text.slice("/schedule".length).trim());
    if (!admin) {
      appendAudit(dir, { sender: who, kind: "schedule", outcome: "refused", detail: "not an admin" }, now);
      return refuse("not allowed: /schedule needs an admin login");
    }
    if (options.adapter.canColdSend !== true) {
      appendAudit(dir, { sender: who, kind: "schedule", outcome: "refused", detail: "adapter cannot cold-send" }, now);
      return refuse("scheduling needs an adapter that can start a conversation");
    }
    if (args === null) return refuse("usage: /schedule <cron> <prompt>");
    let job: ChatJob;
    try {
      job = addChatJob(dir, message.chat, args.cron, args.prompt, now);
    } catch (error) {
      return refuse(`invalid cron: ${error instanceof Error ? error.message : String(error)}`);
    }
    appendAudit(dir, { sender: who, kind: "schedule", outcome: "added", detail: job.cron }, now);
    return reply(`scheduled ${job.id}, next run ${job.nextRun}`);
  }
  if (text === "/audit") {
    const lines = readAudit(dir, AUDIT_SHOWN).map((entry) => {
      const detail = entry.detail === "" ? "" : ` ${entry.detail}`;
      return `${entry.at} ${entry.kind} ${entry.outcome} ${entry.sender}${detail}`;
    });
    return reply(lines.length > 0 ? lines.join("\n") : "no entries");
  }

  if (!consumeRun(dir, now, options.maxRunsPerDay)) {
    appendAudit(dir, { sender: who, kind: "turn", outcome: "budget-exceeded", detail: `limit ${options.maxRunsPerDay} per day` }, now);
    return refuse("daily run limit for this chat is reached");
  }

  const prompt = message.group === true ? `[${who}] ${message.text}` : message.text;
  let answer: string;
  try {
    answer = await options.runTurn({
      sessionKey: sessionKeyFor(options.adapter.id, message.chat, state.generation),
      prompt,
      context: readChannelMemory(dir),
    });
  } catch (error) {
    const detail = redactTokens(error instanceof Error ? error.message : String(error));
    appendAudit(dir, { sender: who, kind: "turn", outcome: "error", detail }, now);
    return refuse("OMC could not answer this message. The chat audit has the failure.");
  }
  if (answer.trim() === "") {
    appendAudit(dir, { sender: who, kind: "turn", outcome: "empty", detail: "" }, now);
    return "dropped";
  }
  appendAudit(dir, { sender: who, kind: "turn", outcome: "ok", detail: "" }, now);
  return reply(answer);
}

/** The persona options of one adapter in production: the state root, the admins, the budget and a headless runner. */
export function personaOptionsFor(adapter: ChatAdapter, stateRoot: string, env: NodeJS.ProcessEnv = process.env): PersonaOptions {
  return {
    stateRoot,
    adapter,
    admins: groupAdmins(env),
    maxRunsPerDay: DEFAULT_MAX_RUNS_PER_DAY,
    runTurn: headlessTurnRunner({ stateRoot, adapterId: adapter.id, cwd: process.cwd(), claudeCommand: "claude" }),
    now: () => new Date(),
  };
}

export interface HeadlessTurnOptions {
  stateRoot: string;
  adapterId: string;
  cwd: string;
  /** The Claude Code command: `claude` in production, a stub in tests */
  claudeCommand: string;
}

/** A TurnRunner that runs `claude --print` once per turn, in the session named by the turn. */
export function headlessTurnRunner(options: HeadlessTurnOptions): TurnRunner {
  const sessionsFile = join(options.stateRoot, "channels", options.adapterId, "sessions.json");
  return async (input) => {
    mkdirSync(dirname(sessionsFile), { recursive: true, mode: 0o700 });
    const result = await runHeadlessTurn({
      routeKey: input.sessionKey,
      prompt: input.prompt,
      cwd: options.cwd,
      sessionsFile,
      claudeCommand: options.claudeCommand,
      appendSystemPrompt: input.context === "" ? undefined : input.context,
    });
    if (!result.ok) throw new Error(result.error);
    return result.stdout;
  };
}

async function sendReply(adapter: ChatAdapter, chat: string, body: string): Promise<"delivered" | "dropped"> {
  const result: NotificationResult = await adapter.sendToChat(chat, body);
  return result.success ? "delivered" : "dropped";
}

/** Splits `<cron> <prompt>`: the first five fields are the cron expression, the rest is the prompt. Null when either is missing. */
function parseScheduleArgs(args: string): { cron: string; prompt: string } | null {
  const match = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+([\s\S]*\S)$/.exec(args);
  return match ? { cron: match[1].replace(/\s+/g, " "), prompt: match[2] } : null;
}

/** The senders with this one added at the end when it is new. Returns the same array when nothing changed. */
function withMember(members: ChatState["members"], id: string, name: string): ChatState["members"] {
  if (members.some((member) => member.id === id)) return members;
  return [...members, { id, name }];
}
