import { type ChannelDestination, type ChannelPlatform } from './channel-transports.js';
/** How often the daemon checks the pointers and the rows. */
export declare const CHANNEL_TICK_MS = 500;
/** A draft is sent this long after the turn's first tool call. */
export declare const DRAFT_DELAY_MS = 1500;
/** A draft is edited at most this often. */
export declare const DRAFT_EDIT_INTERVAL_MS = 2000;
/** A draft is deleted after this long without a row of its turn. */
export declare const DRAFT_SILENCE_MS = 20000;
/** The typing action is repeated this often while a turn runs (Telegram's action lasts about 5 s). */
export declare const TYPING_INTERVAL_MS = 4000;
/** The config fields the channel stream reads; the reply daemon config has them all. */
export interface ChannelStreamConfig {
    telegramBotToken?: string;
    telegramChatId?: string;
    discordBotToken?: string;
    discordChannelId?: string;
    slackBotToken?: string;
    slackChannelId?: string;
}
export interface ChannelStreamOptions {
    flags: ReadonlySet<string>;
    destinations: readonly ChannelDestination[];
    /** Called once per draft that was sent, with the id the chat gave it and the project path of its turn. */
    onDraftSent?: (platform: ChannelPlatform, messageId: string, sessionId: string, tmuxPaneId: string | null, projectPath: string) => void;
    /** Called once per text block that was sent, with the id the chat gave it and the project path of its turn. */
    onBlockSent?: (platform: ChannelPlatform, messageId: string, sessionId: string, tmuxPaneId: string | null, projectPath: string) => void;
    /** Directory of the pointers; default: the channel-stream directory under the global OMC state root. */
    pointerDir?: string;
    /** Repeat interval of the typing action; default TYPING_INTERVAL_MS. */
    typingIntervalMs?: number;
    log?: (message: string) => void;
}
/** Parses the flags of OMC_CHANNEL_STREAM, keeping the known ones. */
export declare function parseChannelStreamFlags(raw: string | undefined): Set<string>;
/** The typing repeat interval from OMC_CHANNEL_TYPING_INTERVAL_S (seconds); the default when unset or not positive. */
export declare function typingIntervalMs(env: NodeJS.ProcessEnv): number;
export declare class ChannelStream {
    private readonly options;
    private readonly turns;
    private readonly pointerDir;
    private readonly log;
    private readonly typingInterval;
    private running;
    constructor(options: ChannelStreamOptions);
    /** One pass at time `now` (ms): new pointers, new rows, and the sends they are due. Never rejects. */
    tick(now: number): Promise<void>;
    private discover;
    private advance;
    private apply;
    /** Sends, edits and silence-deletes the draft of each destination while the turn runs. */
    private syncDrafts;
    /** Sends the typing action when it is due, while the turn runs and the platform has the action. Stops after DRAFT_SILENCE_MS without a row. */
    private syncTyping;
    /**
     * Sends the completed text blocks of the transcript while the turn runs. The newest block is held, since it
     * may be the last one; the end row settles it. Completed blocks go out after a second of silence, or sooner
     * once they reach BLOCK_MAX_CHARS.
     */
    private syncBlocks;
    /**
     * Last step of a turn: the transcript is read once more, then the blocks not sent go out, then the last block.
     * The last block is the end row's text, except that a long text cut in the row is replaced by the newest
     * transcript block. A block the transcript already gave is not sent twice. With `until` (the start time of the next
     * turn) the transcript is read only up to that time, so the text of the next turn stays unread for that turn.
     */
    private finishBlocks;
    /** Adds the transcript's new assistant text blocks to the queue. A missing or unreadable transcript adds none. */
    private readBlocks;
    /**
     * Sends one text block to each destination, cut to the platform's limit. A chunk the chat refuses is not retried
     * (the other destinations may already have it); the log says how many characters of the block did not go out.
     */
    private sendBlock;
    /** Deletes the sent drafts of a turn that ended or was cut off. */
    private closeDrafts;
    private deleteDraft;
    /** Removes the pointer only while it still names this turn; a newer turn may have written its own. */
    private removePointer;
    /** Deletes a pointer file; a pointer that is already gone is not an error. */
    private dropPointer;
}
/** The stream the reply daemon runs, or null when no flag is set or no chat is configured. */
export declare function createDaemonChannelStream(config: ChannelStreamConfig, env?: NodeJS.ProcessEnv, log?: (message: string) => void): ChannelStream | null;
