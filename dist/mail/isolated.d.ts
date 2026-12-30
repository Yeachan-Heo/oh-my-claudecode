export interface MailEnvelopeInput {
    from: string;
    subject: string;
    body: string;
}
/** The mail as untrusted data: a short header and the body, inside the envelope. */
export declare function mailEnvelopeText(mail: MailEnvelopeInput): string;
/** The prompt that starts one isolated run for one mail. */
export declare function mailPrompt(envelope: string): string;
/** The file that holds the reply of the run for one dedupe key. The hash keeps keys apart that differ only in replaced characters. */
export declare function replyPath(outDir: string, key: string): string;
/**
 * Runs claude once with the prompt on stdin and writes its reply to the file that replyPath names. Resolves with the file
 * path. A failed run rejects and writes nothing.
 */
export declare function runIsolated(input: {
    key: string;
    prompt: string;
    outDir: string;
}): Promise<string>;
/** One isolated claude run: the prompt goes to stdin, the reply is its stdout. Shared with the voice calls. */
export declare function claudeReply(prompt: string): Promise<string>;
