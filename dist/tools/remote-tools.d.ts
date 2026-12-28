/**
 * remote_task: runs one task on another host that runs OMC. It talks to that host's remote runner
 * (scripts/remote-serve.mjs, the forced command of an authorized ssh key) over ssh, and keeps every event of the run
 * in the state/remote folder of the OMC state root (.omc/state/remote, or under OMC_STATE_DIR). The host is a name from
 * the ssh registry (src/lib/ssh-hosts.ts).
 */
import { z } from 'zod';
import { type SshHost } from '../lib/ssh-hosts.js';
import type { ToolDefinition } from './types.js';
declare const remoteTaskShape: {
    host: z.ZodString;
    workspace: z.ZodString;
    task: z.ZodString;
    model: z.ZodOptional<z.ZodString>;
    permission_mode: z.ZodOptional<z.ZodEnum<["plan", "default", "acceptEdits", "bypassPermissions"]>>;
    timeout: z.ZodOptional<z.ZodNumber>;
};
type RemoteEvent = {
    event: string;
    [key: string]: unknown;
};
interface Exchange {
    exitCode: number | null;
    stderr: string;
    timedOut: boolean;
    /** Why the call was stopped for a line that is not an event: the start of the line, or the size limit it passed. */
    badLine?: string;
}
/**
 * One ssh call to a host. The request goes to stdin as one line, and stdin stays open while the events arrive. Each
 * event goes to `onEvent`; when it returns true the call closes stdin, so the remote run stops. The call ends when ssh
 * exits, or when the timeout stops it.
 */
export declare function exchange(host: SshHost, request: Record<string, unknown>, timeoutMs: number, onEvent: (event: RemoteEvent) => boolean): Promise<Exchange>;
/** The reply of one run, joined from its completion parts. `completion` is set once the latest reply arrived whole. */
export interface ReplyParts {
    parts: string[];
    /** The number of parts the latest reply announced on its part 0. */
    total?: number;
    /** True once any completion part arrived. */
    started?: boolean;
    /** True when a part did not follow the one before it; the reply then never completes. */
    broken?: boolean;
    completion?: RemoteEvent;
}
/**
 * Adds one completion event to the reply. A part 0 starts a new reply and drops an earlier unfinished or superseded one,
 * so the last reply wins. A part that does not follow the previous one breaks the reply until the next part 0.
 */
export declare function addReplyPart(reply: ReplyParts, event: RemoteEvent): void;
export declare const remoteTools: ToolDefinition<typeof remoteTaskShape>[];
export {};
