/**
 * Files that come with a chat message: Telegram photos and documents, Slack files and Discord attachments.
 * Off unless OMC_CHANNEL_MEDIA=1. A file is saved in the project inbox, <project>/.omc/inbox/<message id>/, with
 * owner-only modes, and the session gets one "[attachment: <path>]" part per saved file. A file over the limit is
 * not downloaded and gets "[attachment: too-large]". The file is untrusted: its name is reduced to a base name
 * and its bytes are never read into the prompt here.
 *
 * The attachment flow follows the idea of openclaw docs/channels/slack/media.md (MIT); no text or code is copied.
 */
/** Most files taken from one message. */
export declare const INBOUND_MAX_FILES = 8;
/** True when OMC_CHANNEL_MEDIA=1 turns on files and locations in chat messages. */
export declare function channelMediaEnabled(env?: NodeJS.ProcessEnv): boolean;
/** The largest file taken, in bytes: mediaMaxMb megabytes, 20 when the config names none or a bad value. */
export declare function mediaLimitBytes(mediaMaxMb: number | undefined): number;
/** One file of a message, as the platform describes it. */
export interface InboundFile {
    /** Name as the platform gives it. It is reduced to a base name before it is used on disk. */
    name: string;
    mime?: string;
    /** Size the platform reports before the download, when it does. */
    size?: number;
    /** Writes the file to `dest`. Rejects when the file is larger than `maxBytes`. */
    download(dest: string, maxBytes: number): Promise<void>;
}
export interface InboundOptions {
    /** The message's inbox directory. It is created with owner-only mode when the first file is saved. */
    inboxDir: string;
    /** Largest file taken, in bytes. */
    maxBytes: number;
    /** Longest transcript kept, in characters; a longer transcript is cut. The file paths are never cut. */
    maxVoiceChars: number;
    /** Turns a downloaded audio file into its text; empty when nothing was said. Rejects when it cannot. */
    transcribe(audioPath: string): Promise<string>;
}
/**
 * Saves the files of one message and returns the pane parts that name them, in order. An audio file is not kept: it
 * is transcribed and its text is returned as "[voice] <text>". A file that fails to download leaves no partial file
 * and gets "[attachment: unavailable]".
 */
export declare function renderInboundParts(files: readonly InboundFile[], options: InboundOptions): Promise<string[]>;
/**
 * The base name of a platform file name, limited to letters, digits, dots, dashes and underscores. A name that
 * starts with a dot gets no leading dot, so the file is never hidden.
 */
export declare function safeFileName(name: string): string;
/** Discord attachment as the message object gives it. */
export interface DiscordAttachment {
    id: string;
    filename: string;
    size?: number;
    url: string;
    content_type?: string;
}
/** Discord attachments as inbound files. Their CDN links need no token. */
export declare function discordInboundFiles(attachments: readonly DiscordAttachment[]): InboundFile[];
/** Slack file as the message event gives it (scope files:read). */
export interface SlackFile {
    id: string;
    name: string;
    mimetype?: string;
    size?: number;
    url_private_download?: string;
}
/** Slack files as inbound files, downloaded with the bot token. */
export declare function slackInboundFiles(files: readonly SlackFile[], botToken: string): InboundFile[];
