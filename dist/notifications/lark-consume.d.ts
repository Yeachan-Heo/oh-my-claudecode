/**
 * Realtime Lark events from `lark-cli event consume <event type>`: one process per app, one JSON event per stdout line.
 */
import { type ChildProcess } from "child_process";
import type { FeishuMessage } from "./feishu.js";
export interface LarkConsumerHandle {
    child: ChildProcess;
    /** Resolves with the exit code once the process has closed its output (null when it was ended by a signal) */
    closed: Promise<number | null>;
    /** Ends the process with SIGTERM */
    stop(): void;
}
/**
 * Starts one `lark-cli event consume` process. Each stdout line is a JSON event; a line that is not JSON is reported and
 * skipped. The process keeps its stdin open: lark-cli ends an unbounded consume when stdin reaches EOF, so the pipe lives
 * until the consumer is stopped or the daemon exits. Each stderr line goes to `onStderr`; the caller redacts it.
 */
export declare function startLarkEventConsumer(options: {
    command: string;
    args: string[];
    onEvent: (event: unknown) => void;
    onError?: (error: unknown) => void;
    onStderr?: (line: string) => void;
}): LarkConsumerHandle;
/**
 * The `im.message.receive_v1` line of `lark-cli event consume` as the message shape the reply listener reads; undefined for
 * any other line. The line is the flat ImMessageReceiveOutput of lark-cli v1.0.101: `content` is the rendered text of the
 * message, `reply_to` the parent message and `mentions[].id` the mentioned open_id.
 */
export declare function feishuMessageFromEvent(event: unknown): FeishuMessage | undefined;
