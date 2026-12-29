/**
 * Files that come with a chat message: Telegram photos and documents, Slack files and Discord attachments.
 * Off unless OMC_CHANNEL_MEDIA=1. A file is saved in the project inbox, <project>/.omc/inbox/<message id>/, with
 * owner-only modes, and the session gets one "[attachment: <path>]" part per saved file. The file is untrusted: its
 * name is reduced to a base name, its bytes must match a known type (media-classify.ts) before it is kept, and its
 * bytes are never read into the prompt here.
 *
 * Limits: at most 5 files per message; an image is at most 8 MiB, any other file at most mediaMaxMb (default 20 MB).
 * Discord and Slack downloads go only to their own hosts over https, and a download is cut off as soon as it passes
 * its limit. A message without text that carries files gets "[user sent N attachment(s)]" in place of the text.
 *
 * The attachment flow follows the idea of openclaw docs/channels/slack/media.md (MIT); no text or code is copied.
 */
/** Most files taken from one message. */
export declare const INBOUND_MAX_FILES = 5;
/** Time allowed for one attachment download: a total limit for HTTP downloads, an idle limit for Telegram. */
export declare const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 30000;
/** True when OMC_CHANNEL_MEDIA=1 turns on files and locations in chat messages. */
export declare function channelMediaEnabled(env?: NodeJS.ProcessEnv): boolean;
/** The largest file taken, in bytes: mediaMaxMb megabytes, 20 when the config names none or a bad value. */
export declare function mediaLimitBytes(mediaMaxMb: number | undefined): number;
/** Thrown by a download that passes its limit, before or during the transfer. */
export declare class AttachmentTooLargeError extends Error {
    constructor();
}
/** One file of a message, as the platform describes it. */
export interface InboundFile {
    /** Name as the platform gives it. It is reduced to a base name before it is used on disk. */
    name: string;
    mime?: string;
    /** Size the platform reports before the download, when it does. */
    size?: number;
    /** Writes the file to `dest`. Throws AttachmentTooLargeError when the file is larger than `maxBytes`. */
    download(dest: string, maxBytes: number): Promise<void>;
}
export interface InboundOptions {
    /** The message's inbox directory. It is created with owner-only mode when the first file is saved. */
    inboxDir: string;
    /** Largest file that is not an image, in bytes. */
    maxBytes: number;
    /** Longest transcript kept, in characters; a longer transcript is cut. The file paths are never cut. */
    maxVoiceChars: number;
    /** Turns a downloaded audio file into its text; empty when nothing was said. Rejects when it cannot. */
    transcribe(audioPath: string): Promise<string>;
}
/** Text that stands in for the caption of a message with files and no text. */
export declare function attachmentPlaceholder(text: string, fileCount: number): string;
/**
 * The text that goes before the parts of a message: its own text, or the placeholder when it has none and carries files.
 * A message whose audio became a transcript keeps no placeholder: the transcript is its text.
 */
export declare function messageLead(text: string, fileCount: number, parts: readonly string[]): string;
/** The whole text of a message with files: its lead, then the parts that name them. */
export declare function messageText(text: string, fileCount: number, parts: readonly string[]): string;
/**
 * Saves the files of one message and returns the pane parts that name them, in order. An audio file is not kept: it
 * is transcribed and its text is returned as "[voice] <text>". A file that fails to download leaves no partial file
 * and gets "[attachment: unavailable]"; a file of an unknown type gets "[attachment: type not recognized]".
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
/**
 * Slack files as inbound files, downloaded with the bot token. A URL off Slack is unavailable without a request, so the
 * token never leaves Slack.
 */
export declare function slackInboundFiles(files: readonly SlackFile[], botToken: string): InboundFile[];
