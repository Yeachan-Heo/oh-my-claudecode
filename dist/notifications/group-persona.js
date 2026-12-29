/**
 * Group persona for chat adapters: one session per chat (the route key has no sender), every turn prefixed with the
 * sender's name, and chat commands. A command is answered without a run. The turns of a chat run one at a time, and
 * the scheduled runs of the chat wait in the same queue. Each chat keeps its own state directory: its session records
 * and a fixed work directory, so a restart from another project resumes the same sessions in the same place.
 * The runs go through a TurnRunner; production runs `claude --print` per chat with headlessTurnRunner.
 *
 * Switches: OMC_CHANNEL_GROUP_PERSONA=1 turns the layer on; OMC_CHANNEL_GROUP_ADMINS lists the logins that may
 * clear the session, manage the schedules and send files.
 */
import { mkdirSync, readFileSync, realpathSync, statSync } from "fs";
import { isAbsolute, join, relative, resolve, sep } from "path";
import { appendAudit, appendChannelMemory, chatDir, consumeRun, queueChatTurn, readAudit, readChannelMemory, readChatState, sessionKeyFor, writeChatState, } from "./chat-state.js";
import { runHeadlessTurn } from "./headless-runner.js";
import { redactTokens } from "./redact.js";
import { addChatJob, listChatJobs, removeChatJob } from "./channel-cron.js";
/** Turns one chat may run per local day, unless the owner sets otherwise. */
export const DEFAULT_MAX_RUNS_PER_DAY = 50;
const AUDIT_SHOWN = 50;
const CLEAR_CONFIRM_REQUEST = "send /clear confirm";
/** The session records of one chat, inside its state directory. */
const SESSIONS_FILE = "sessions.json";
/** The directory the runs of one chat start in, inside its state directory. */
const WORK_DIR = "workdir";
/** The kinds `/send` takes as its first word. Each kind has its own size limit in the adapter. */
const SEND_KINDS = ["image", "video", "voice", "file"];
/** Largest file `/send` reads from the work directory; the adapter then applies the limit of the kind. */
const MAX_SEND_FILE_BYTES = 20 * 1024 * 1024;
export function groupPersonaEnabled(env = process.env) {
    return env.OMC_CHANNEL_GROUP_PERSONA === "1";
}
/** Logins allowed to clear a session and to manage the schedules: a comma list, blanks ignored. */
export function groupAdmins(env = process.env) {
    return (env.OMC_CHANNEL_GROUP_ADMINS ?? "")
        .split(",")
        .map((login) => login.trim())
        .filter((login) => login !== "");
}
/**
 * Handles one message of a chat: a command is answered from the chat state, a text is run as a turn and its answer is
 * sent back to the chat. Returns "delivered" when the answer was sent, "dropped" when it was refused or failed.
 */
export async function handleChatMessage(message, options) {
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
    const reply = async (body) => (await sendReply(options, message, body)).success ? "delivered" : "dropped";
    const refuse = async (body) => {
        await sendReply(options, message, body);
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
        if (line === "")
            return refuse("usage: /remember <text>");
        appendChannelMemory(dir, `[${who}] ${line}`);
        return reply("remembered");
    }
    if (text === "/schedule list") {
        if (!admin) {
            appendAudit(dir, { sender: who, kind: "schedule", outcome: "refused", detail: "not an admin" }, now);
            return refuse("not allowed: /schedule list needs an admin login");
        }
        const jobs = listChatJobs(dir);
        return reply(jobs.length > 0 ? jobs.map((job) => `${job.id} ${job.cron}, next ${job.nextRun}`).join("\n") : "no scheduled jobs");
    }
    if (text === "/unschedule" || text.startsWith("/unschedule ")) {
        if (!admin) {
            appendAudit(dir, { sender: who, kind: "schedule", outcome: "refused", detail: "not an admin" }, now);
            return refuse("not allowed: /unschedule needs an admin login");
        }
        const id = text.slice("/unschedule".length).trim();
        if (id === "")
            return refuse("usage: /unschedule <id>");
        const removed = removeChatJob(dir, id);
        appendAudit(dir, { sender: who, kind: "schedule", outcome: removed ? "removed" : "not-found", detail: id }, now);
        return reply(removed ? `unscheduled ${id}` : `no scheduled job ${id}`);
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
        if (args === null)
            return refuse("usage: /schedule <cron> <prompt>");
        let job;
        try {
            job = addChatJob(dir, message.chat, args.cron, args.prompt, now);
        }
        catch (error) {
            return refuse(`invalid cron: ${error instanceof Error ? error.message : String(error)}`);
        }
        appendAudit(dir, { sender: who, kind: "schedule", outcome: "added", detail: job.cron }, now);
        return reply(`scheduled ${job.id}, next run ${job.nextRun}`);
    }
    if (text === "/send" || text.startsWith("/send ")) {
        if (!admin) {
            appendAudit(dir, { sender: who, kind: "send", outcome: "refused", detail: "not an admin" }, now);
            return refuse("not allowed: /send needs an admin login");
        }
        return sendMediaCommand(message, dir, who, now, options, text.slice("/send".length).trim());
    }
    if (text === "/audit") {
        const lines = readAudit(dir, AUDIT_SHOWN).map((entry) => {
            const detail = entry.detail === "" ? "" : ` ${entry.detail}`;
            return `${entry.at} ${entry.kind} ${entry.outcome} ${entry.sender}${detail}`;
        });
        return reply(lines.length > 0 ? lines.join("\n") : "no entries");
    }
    return queueChatTurn(dir, () => runChatTurn(message, dir, who, now, options));
}
/** One turn of a chat: the budget, the run, then the answer. Called only from the chat's queue. */
async function runChatTurn(message, dir, who, now, options) {
    if (!consumeRun(dir, now, options.maxRunsPerDay)) {
        appendAudit(dir, { sender: who, kind: "turn", outcome: "budget-exceeded", detail: `limit ${options.maxRunsPerDay} per day` }, now);
        await sendReply(options, message, "daily run limit for this chat is reached");
        return "dropped";
    }
    // Read after the queue reached this turn, so a `/clear confirm` that came before it is in effect.
    const state = readChatState(dir);
    let answer;
    try {
        answer = await options.runTurn({
            sessionKey: sessionKeyFor(options.adapter.id, message.chat, state.generation),
            chatDir: dir,
            prompt: `[${who}] ${message.text}`,
            context: readChannelMemory(dir),
        });
    }
    catch (error) {
        const detail = redactTokens(error instanceof Error ? error.message : String(error));
        appendAudit(dir, { sender: who, kind: "turn", outcome: "error", detail }, now);
        await sendReply(options, message, "OMC could not answer this message. The chat audit has the failure.");
        return "dropped";
    }
    if (answer.trim() === "") {
        appendAudit(dir, { sender: who, kind: "turn", outcome: "empty", detail: "" }, now);
        return "dropped";
    }
    const sent = await sendReply(options, message, answer);
    if (!sent.success) {
        appendAudit(dir, { sender: who, kind: "turn", outcome: "send-failed", detail: redactTokens(sent.error ?? "send failed") }, now);
        return "dropped";
    }
    appendAudit(dir, { sender: who, kind: "turn", outcome: "ok", detail: "" }, now);
    return "delivered";
}
/** The persona options of one adapter in production: the state root, the admins, the budget and a headless runner. */
export function personaOptionsFor(adapter, stateRoot, wiring) {
    return {
        stateRoot,
        adapter,
        admins: groupAdmins(wiring.env),
        maxRunsPerDay: DEFAULT_MAX_RUNS_PER_DAY,
        runTurn: headlessTurnRunner({ claudeCommand: "claude", providerEnv: wiring.providerEnv }),
        now: () => new Date(),
        log: wiring.log,
    };
}
/**
 * A TurnRunner that runs `claude --print` once per turn. The session is the one named by the turn, its records are in
 * the chat's state directory, and the run starts in the chat's work directory.
 */
export function headlessTurnRunner(options) {
    return async (input) => {
        const workDir = join(input.chatDir, WORK_DIR);
        mkdirSync(workDir, { recursive: true, mode: 0o700 });
        const result = await runHeadlessTurn({
            routeKey: input.sessionKey,
            prompt: neutralizeMentions(input.prompt),
            cwd: workDir,
            sessionsFile: join(input.chatDir, SESSIONS_FILE),
            claudeCommand: options.claudeCommand,
            // The persona has no tools and reads no settings file of the host (see headless-runner.ts): it answers from the
            // prompt and the channel memory, never from the files of the host.
            allowedTools: [],
            appendSystemPrompt: input.context === "" ? undefined : neutralizeMentions(input.context),
            // Attachments and the automatic memory are off: an @ reaches the run as text and not as a file (see
            // neutralizeMentions), and the run keeps no memory of the owner.
            env: { ...options.providerEnv, CLAUDE_CODE_DISABLE_ATTACHMENTS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
        });
        if (!result.ok)
            throw new Error(result.aborted ? "the run was aborted" : result.error);
        return result.stdout;
    };
}
/**
 * A file mention is an `@` directly followed by a path. Every `@` in the text of a chat, in a sender name, in a scheduled
 * prompt or in the channel memory gets a space after it, so the run reads it as plain text.
 */
function neutralizeMentions(text) {
    return text.replace(/@/g, "@ ");
}
/**
 * Sends a reply to the message's chat, as a passive reply to that message. A refused send is logged with its redacted
 * error, never with the text of the reply.
 */
async function sendReply(options, message, body) {
    const result = await options.adapter.sendToChat(message.chat, body, { messageId: message.messageId });
    if (!result.success) {
        options.log(`WARN: ${options.adapter.id} reply not sent: ${redactTokens(result.error ?? "send failed")}`);
    }
    return result;
}
/**
 * `/send <kind> <https URL or file name>`, an admin command: one media file goes to the chat as a passive reply to the
 * command. A file name is read from the chat's work directory only.
 */
async function sendMediaCommand(message, dir, who, now, options, args) {
    const refuse = async (body) => {
        appendAudit(dir, { sender: who, kind: "send", outcome: "refused", detail: body }, now);
        await sendReply(options, message, body);
        return "dropped";
    };
    const match = /^(\S+)\s+(\S[\s\S]*)$/.exec(args);
    if (match === null || !SEND_KINDS.includes(match[1])) {
        return refuse(`usage: /send <${SEND_KINDS.join("|")}> <https URL or file name>`);
    }
    const kind = match[1];
    const source = match[2].trim();
    let media;
    if (source.startsWith("https://")) {
        media = { kind, url: source };
    }
    else {
        const bytes = chatFileBytes(join(dir, WORK_DIR), source);
        if (typeof bytes === "string")
            return refuse(bytes);
        media = { kind, bytes };
    }
    if (options.adapter.sendMediaToChat === undefined)
        return refuse("this chat cannot receive files");
    const result = await options.adapter.sendMediaToChat(message.chat, media, { messageId: message.messageId });
    if (!result.success) {
        const error = redactTokens(result.error ?? "send failed");
        appendAudit(dir, { sender: who, kind: "send", outcome: "send-failed", detail: error }, now);
        await sendReply(options, message, `file not sent: ${error}`);
        return "dropped";
    }
    appendAudit(dir, { sender: who, kind: "send", outcome: "sent", detail: `${kind} ${"url" in media ? "url" : "file"}` }, now);
    return "delivered";
}
/**
 * The bytes of a file in the chat's work directory, or the reason it cannot be read. The real path must stay inside the
 * directory, so neither `..` nor a link leads out of it.
 */
function chatFileBytes(workDir, name) {
    if (isAbsolute(name))
        return "file must be inside the chat work directory";
    let root;
    let file;
    try {
        root = realpathSync(workDir);
        file = realpathSync(resolve(workDir, name));
    }
    catch {
        return "file not found in the chat work directory";
    }
    const inside = relative(root, file);
    if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
        return "file must be inside the chat work directory";
    }
    const info = statSync(file);
    if (!info.isFile())
        return "not a regular file";
    if (info.size > MAX_SEND_FILE_BYTES)
        return `file is too large (limit ${MAX_SEND_FILE_BYTES} bytes)`;
    return readFileSync(file);
}
/** Splits `<cron> <prompt>`: the first five fields are the cron expression, the rest is the prompt. Null when either is missing. */
function parseScheduleArgs(args) {
    const match = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+([\s\S]*\S)$/.exec(args);
    return match ? { cron: match[1].replace(/\s+/g, " "), prompt: match[2] } : null;
}
/** The senders with this one added at the end when it is new. Returns the same array when nothing changed. */
function withMember(members, id, name) {
    if (members.some((member) => member.id === id))
        return members;
    return [...members, { id, name }];
}
