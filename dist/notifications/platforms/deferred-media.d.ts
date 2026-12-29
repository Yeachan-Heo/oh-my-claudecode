/**
 * Files of a chat message that are fetched after the webhook has answered. A webhook route parses a message without
 * touching its files: their descriptions ride on the message object into the durable queue, and the adapter's
 * beforePrompt hook fetches, classifies and transcribes them once the sender is checked again. A marker written by the
 * first render keeps a redelivered message from fetching its files twice.
 *
 * Shared by the platforms with deferred media: deferInboundMedia (route side) and renderDeferredMedia (queue side).
 */
import type { InboundMessage } from "../inbound-router.js";
/** One file of a message as data only: no token and no open connection, so it survives the queue. */
export interface DeferredFile {
    name: string;
    mime?: string;
    /** Where the file is: an https address, or the media id for a platform that fetches by id (WhatsApp Cloud). */
    url: string;
    /** True when the download carries the platform's token. Teams sends it only to files on its service host. */
    bot: boolean;
}
/** The text the sender wrote and the files that come with it. */
export interface DeferredMedia {
    /** The sender's own text, without the placeholder for files. */
    typed: string;
    files: DeferredFile[];
}
export interface RenderDeferredOptions {
    /** Sender gate, checked again before any file is fetched. */
    allowed(senderId: string): boolean;
    /** False when files are not taken at all (OMC_CHANNEL_MEDIA is off): the text is kept, without the files. */
    enabled: boolean;
    /** Directory of this message: its files and its marker. */
    folder: string;
    /** Largest file that is not an image, in bytes. */
    maxBytes: number;
    /** Longest transcript kept, in characters. */
    maxVoiceChars: number;
    download(file: DeferredFile, dest: string, maxBytes: number): Promise<void>;
    transcribe(audioPath: string): Promise<string>;
}
/** Attaches the deferred files to a parsed message. Nothing is fetched here. */
export declare function deferInboundMedia<T extends InboundMessage>(message: T, media: DeferredMedia): T & {
    deferredMedia: DeferredMedia;
};
/** The deferred files of a message, or undefined when it has none or the stored shape is not valid. */
export declare function deferredMediaOf(message: InboundMessage): DeferredMedia | undefined;
/**
 * Fetches, classifies and transcribes the deferred files of one message, then sets the message text. Returns false when
 * the sender is no longer allowed, before any file is fetched, so the caller drops the message. Never throws: a file
 * that fails is left as "[attachment: unavailable]". A message whose marker matches its chat and id keeps the parts of
 * the first render and fetches nothing.
 */
export declare function renderDeferredMedia(message: InboundMessage, options: RenderDeferredOptions): Promise<boolean>;
/**
 * Writes a download to `dest` with owner-only mode. The declared length is checked first, then the body is read in
 * chunks and cut off as soon as it passes `maxBytes`; nothing is written in that case.
 */
export declare function streamToFile(response: Response, dest: string, maxBytes: number): Promise<void>;
