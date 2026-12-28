/**
 * One voice turn: record, transcribe, and type the text into a tmux pane.
 * The configured stop phrase (voice.stopPhrase, default "stop") only stops speech.
 */
export type ListenOutcome = "sent" | "stopped" | "empty";
/**
 * Records one utterance and returns what happened. Text goes to the pane with
 * Enter after sanitizeReplyInput; a stop phrase only interrupts speech.
 */
export declare function listenOnce(paneId: string, env?: NodeJS.ProcessEnv): Promise<ListenOutcome>;
