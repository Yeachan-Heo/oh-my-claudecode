/**
 * Voice messages on Telegram, both ways. Off by default: the reply listener reads voice messages only with
 * OMC_VOICE_TELEGRAM=1 and the notification path sends voice replies only with OMC_VOICE_TELEGRAM_REPLY=1.
 *
 * Audio goes through ffmpeg with argv only (never a shell) and in an environment without OMC_* variables or
 * credentials. Nothing here is started unless one of the two switches is set.
 *
 * The voice-note format and the ffmpeg steps follow hermes-agent apps/docs/content/en/user-guide/features/tts.md
 * (MIT). No code is copied.
 */
import type { NotificationResult, TelegramNotificationConfig } from "./types.js";
import type { VoiceOrigin } from "./reply-listener.js";
/** Longest incoming voice message that is transcribed. */
export declare const VOICE_MAX_SECONDS = 120;
/** Largest incoming voice message, in bytes, that is downloaded (Bot API getFile limit). */
export declare const VOICE_MAX_BYTES: number;
/** A voice reply is sent only this long after the last incoming voice message. */
export declare const VOICE_REPLY_WINDOW_MS: number;
/** Longest a whole Telegram GET may take, however slowly its bytes arrive. A voice message of at most two minutes is far below it. */
export declare const TELEGRAM_TOTAL_TIMEOUT_MS = 60000;
/**
 * True when the incoming voice message that opened the window was delivered to `sessionId` at most
 * VOICE_REPLY_WINDOW_MS before `now`. Another session's voice message does not open it.
 */
export declare function voiceReplyWindowOpen(origin: VoiceOrigin | null | undefined, sessionId: string, now?: number): boolean;
/** Runs ffmpeg with the given arguments after the fixed options. Rejects with the reason; a missing binary is named. */
export declare function runFfmpeg(args: string[], env?: NodeJS.ProcessEnv): Promise<void>;
/**
 * Downloads an incoming file to `destPath` with owner-only permissions. The Bot API path with the token is built
 * here and never appears in an error message. `maxBytes` is the largest file taken (the Bot API serves files up to 20 MB).
 * `timeoutMs` is the socket idle timeout of each request.
 */
export declare function downloadTelegramFile(botToken: string, fileId: string, destPath: string, maxBytes?: number, timeoutMs?: number): Promise<void>;
/**
 * Renders a reply as a voice note and sends it as a reply to `replyTo`. The text is the already redacted
 * last assistant message. speechText turns it into speech, and it is read in `voice.voiceId` from .omc-config.json.
 * Throws when the speech or the conversion fails (ffmpeg missing included); the caller logs the reason.
 */
export declare function sendVoiceReply(config: TelegramNotificationConfig, text: string, replyTo: string | undefined, env?: NodeJS.ProcessEnv): Promise<NotificationResult>;
