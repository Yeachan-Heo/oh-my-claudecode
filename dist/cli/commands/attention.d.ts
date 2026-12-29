/**
 * `omc attention` - the sessions and OMC items that wait for you. The list needs no switch; replies into a session and the
 * HUD cache stay behind OMC_ATTENTION=1.
 */
import { type AttentionResult } from '../../features/attention/index.js';
export interface AttentionArgs {
    json?: boolean;
    all?: boolean;
    /** Write the HUD cache and print nothing (the HUD runs this in the background). */
    refreshCache?: boolean;
}
export interface AttentionOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
}
export interface AttentionCommandResult {
    code: number;
    stdout: string;
}
/**
 * One group per location, in the order the items arrive. A host that did not answer is named first. The open wishes
 * follow in their own section, after the queue.
 */
export declare function renderAttentionText(result: AttentionResult): string;
/**
 * Sends `text` into the panel of a session, through the injection the messenger replies use (same sanitising, same
 * pane paths). A session with no known panel is not sent to; the answer then goes to its terminal.
 */
export declare function attentionReply(sessionId: string, text: string, options?: AttentionOptions): Promise<AttentionCommandResult>;
export declare function attentionCommand(args: AttentionArgs, options?: AttentionOptions): Promise<AttentionCommandResult>;
