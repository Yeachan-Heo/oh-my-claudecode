/**
 * Outbound media to a QQ chat. A file is either an https URL, which the platform fetches itself, or bytes the caller
 * holds. A URL is fetched here in a bounded stream, without following redirects; its first bytes are checked with the
 * attachment classifier, and only a file of the requested kind is uploaded: `files` with the file type, then a message
 * of type 7 that carries the returned file_info. A voice message must be a WAV URL: the platform converts it to SILK
 * from `voice_wav_url`, so voice bytes are refused. A reply target makes the message a passive reply. Runs only with
 * OMC_CHANNEL_MEDIA=1.
 */
import type { NotificationResult } from "../types.js";
import type { ReplyTarget } from "./registry.js";
/** QQ file types of the kinds: 1 image, 2 video, 3 voice, 4 file. */
export declare const QQ_MEDIA_TYPE: {
    readonly image: 1;
    readonly video: 2;
    readonly voice: 3;
    readonly file: 4;
};
export type QqMediaKind = keyof typeof QQ_MEDIA_TYPE;
export declare function qqMediaKindOf(kind: string): QqMediaKind | undefined;
/** Largest file of a kind, in bytes: 8 MiB for an image, 20 MiB for the rest. */
export declare function qqMediaLimitBytes(kind: QqMediaKind): number;
export interface QqMediaOptions {
    /** `c2c:<openid>` or `group:<openid>` */
    chat: string;
    kind: string;
    /** An https URL the platform fetches. Give either this or `bytes`. */
    url?: string;
    /** The file itself, uploaded as data. Give either this or `url`. */
    bytes?: Buffer;
    /** The inbound message this file answers: the message is sent as a passive reply to it. */
    replyTo?: ReplyTarget;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
}
/** Sends one media file to a QQ chat. Every refusal is reported in the result, before the upload when it is about the file. */
export declare function sendQqMedia(options: QqMediaOptions): Promise<NotificationResult>;
