/**
 * Realtime Lark events from `lark-cli event consume <event type>`: one process per app, one JSON event per stdout line.
 */
import { spawn } from "child_process";
import { createInterface } from "readline";
/**
 * Starts one `lark-cli event consume` process. Each stdout line is a JSON event; a line that is not JSON is reported and
 * skipped. The process keeps its stdin open: lark-cli ends an unbounded consume when stdin reaches EOF, so the pipe lives
 * until the consumer is stopped or the daemon exits. Each stderr line goes to `onStderr`; the caller redacts it.
 */
export function startLarkEventConsumer(options) {
    const child = spawn(options.command, options.args, { stdio: ["pipe", "pipe", "pipe"] });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
        if (line.trim() === "")
            return;
        let event;
        try {
            event = JSON.parse(line);
        }
        catch {
            options.onError?.(new Error("lark-cli printed a line that is not JSON"));
            return;
        }
        // A handler that throws must not end the reading: the error is reported and the next line is read
        try {
            options.onEvent(event);
        }
        catch (error) {
            options.onError?.(error);
        }
    });
    const errorLines = createInterface({ input: child.stderr });
    errorLines.on("line", (line) => {
        if (line.trim() !== "")
            options.onStderr?.(line);
    });
    child.on("error", (error) => options.onError?.(error));
    const closed = new Promise((resolve) => {
        child.on("close", (code) => resolve(code));
    });
    return { child, closed, stop: () => void child.kill("SIGTERM") };
}
/**
 * lark-cli renders each mention of the text as `@<name>`. The mentioned names are removed here, as the `@_user_N` keys are
 * removed from the history, so the reply reads as the text the user typed: "@Bot approve" is "approve".
 */
function stripMentionNames(content, mentions) {
    let text = content;
    for (const mention of Array.isArray(mentions) ? mentions : []) {
        const name = mention?.name;
        if (typeof name === "string" && name !== "")
            text = text.split(`@${name}`).join("");
    }
    return text.trim();
}
/**
 * The `im.message.receive_v1` line of `lark-cli event consume` as the message shape the reply listener reads; undefined for
 * any other line. The line is the flat ImMessageReceiveOutput of lark-cli v1.0.101: `content` is the rendered text of the
 * message, `reply_to` the parent message and `mentions[].id` the mentioned open_id.
 */
export function feishuMessageFromEvent(event) {
    const line = event;
    if (line.type !== "im.message.receive_v1")
        return undefined;
    if (typeof line.message_id !== "string" || typeof line.chat_id !== "string" || typeof line.sender_id !== "string") {
        return undefined;
    }
    return {
        message_id: line.message_id,
        msg_type: typeof line.message_type === "string" ? line.message_type : "",
        create_time: typeof line.create_time === "string" ? line.create_time : "",
        chat_id: line.chat_id,
        sender: { id: line.sender_id, sender_type: typeof line.sender_type === "string" ? line.sender_type : undefined },
        // The reply path parses the JSON body of a text message, so the rendered text is wrapped in that shape
        body: typeof line.content === "string" ? { content: JSON.stringify({ text: stripMentionNames(line.content, line.mentions) }) } : undefined,
        parent_id: typeof line.reply_to === "string" && line.reply_to !== "" ? line.reply_to : undefined,
        mentions: Array.isArray(line.mentions) ? line.mentions : undefined,
    };
}
