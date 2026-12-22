/**
 * Outbound media to a QQ chat. A file is either an https URL, which the platform fetches itself, or bytes the caller
 * holds. A URL is fetched here in a bounded stream, without following redirects; its first bytes are checked with the
 * attachment classifier, and only a file of the requested kind is uploaded: `files` with the file type, then a message
 * of type 7 that carries the returned file_info. A voice message must be a WAV URL: the platform converts it to SILK
 * from `voice_wav_url`, so voice bytes are refused. A reply target makes the message a passive reply. Runs only with
 * OMC_CHANNEL_MEDIA=1.
 */

import { classifyMedia, type MediaKind } from "../media-classify.js";
import type { NotificationResult } from "../types.js";
import type { ReplyTarget } from "./registry.js";
import { postQqApi, qqBotSettings, qqChatPath, qqReplyFields } from "./qqbot.js";

const MIB = 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
/** The upload carries the whole file as base64 in one body, so it gets more time than a plain API request. */
const FILE_UPLOAD_TIMEOUT_MS = 120_000;
/** QQ file types of the kinds: 1 image, 2 video, 3 voice, 4 file. */
export const QQ_MEDIA_TYPE = { image: 1, video: 2, voice: 3, file: 4 } as const;
export type QqMediaKind = keyof typeof QQ_MEDIA_TYPE;
const IMAGE_KINDS: readonly MediaKind[] = ["png", "jpeg", "gif", "webp"];

export function qqMediaKindOf(kind: string): QqMediaKind | undefined {
  return Object.prototype.hasOwnProperty.call(QQ_MEDIA_TYPE, kind) ? (kind as QqMediaKind) : undefined;
}

/** Largest file of a kind, in bytes: 8 MiB for an image, 20 MiB for the rest. */
export function qqMediaLimitBytes(kind: QqMediaKind): number {
  return kind === "image" ? 8 * MIB : 20 * MIB;
}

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

type LoadedMedia = { ok: true; bytes: Buffer; url?: URL } | { ok: false; error: string };

/** Sends one media file to a QQ chat. Every refusal is reported in the result, before the upload when it is about the file. */
export async function sendQqMedia(options: QqMediaOptions): Promise<NotificationResult> {
  const fail = (error: string): NotificationResult => ({ platform: "qqbot", success: false, error });
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (env.OMC_CHANNEL_MEDIA !== "1") return fail("QQ media is off: set OMC_CHANNEL_MEDIA=1");
  const kind = qqMediaKindOf(options.kind);
  if (kind === undefined) return fail("QQ media kind must be image, video, voice or file");
  if ((options.url === undefined) === (options.bytes === undefined)) return fail("give either a media URL or media bytes");
  const filesPath = qqChatPath(options.chat, "files");
  const messagesPath = qqChatPath(options.chat, "messages");
  if (filesPath === null || messagesPath === null) return fail("chat must be c2c:<openid> or group:<openid>");
  const settings = qqBotSettings(env);
  if (!settings.appId || !settings.clientSecret) return fail("OMC_QQBOT_APP_ID and OMC_QQBOT_CLIENT_SECRET must be set");
  const api = { ...settings, appId: settings.appId, clientSecret: settings.clientSecret };

  const loaded = await loadMedia(options, kind, fetchImpl);
  if (!loaded.ok) return fail(loaded.error);
  const problem = kindProblem(kind, classifyMedia(loaded.bytes.subarray(0, 12)));
  if (problem !== undefined) return fail(problem);

  const upload =
    loaded.url === undefined
      ? { file_type: QQ_MEDIA_TYPE[kind], file_data: loaded.bytes.toString("base64"), srv_send_msg: false }
      : kind === "voice"
        ? { file_type: QQ_MEDIA_TYPE.voice, voice_wav_url: loaded.url.href, srv_send_msg: false }
        : { file_type: QQ_MEDIA_TYPE[kind], url: loaded.url.href, srv_send_msg: false };
  try {
    const uploaded = (await postQqApi(api, filesPath, upload, fetchImpl, FILE_UPLOAD_TIMEOUT_MS)) as { file_info?: unknown } | null;
    if (typeof uploaded?.file_info !== "string") return fail("QQ Bot upload returned no file_info");
    await postQqApi(
      api,
      messagesPath,
      { msg_type: 7, media: { file_info: uploaded.file_info }, ...qqReplyFields(options.replyTo) },
      fetchImpl,
    );
  } catch (error) {
    return fail(`QQ Bot media send failed: ${String(error)}`);
  }
  return { platform: "qqbot", success: true };
}

/** The bytes of the file to send: the caller's bytes, or the body of the URL read within the limit. */
async function loadMedia(options: QqMediaOptions, kind: QqMediaKind, fetchImpl: typeof fetch): Promise<LoadedMedia> {
  const limit = qqMediaLimitBytes(kind);
  if (options.bytes !== undefined) {
    if (kind === "voice") return { ok: false, error: "voice must be sent from a WAV https URL, not as bytes" };
    if (options.bytes.byteLength > limit) return { ok: false, error: `media is too large (limit ${limit} bytes)` };
    return { ok: true, bytes: options.bytes };
  }
  let url: URL;
  try {
    url = new URL(options.url ?? "");
  } catch {
    return { ok: false, error: "media URL is not a valid URL" };
  }
  if (url.protocol !== "https:") return { ok: false, error: "media URL must be https" };
  try {
    const downloaded = await downloadBounded(url, limit, fetchImpl);
    return downloaded.ok ? { ok: true, bytes: downloaded.bytes, url } : downloaded;
  } catch (error) {
    return { ok: false, error: `media download failed: ${String(error)}` };
  }
}

/** Why a file of the bytes found cannot be sent as the kind, or undefined when it can. */
function kindProblem(kind: QqMediaKind, found: MediaKind | null): string | undefined {
  if (kind === "voice") return found === "wav" ? undefined : "voice must be a WAV file";
  if (found === null) return "media type not recognized";
  if (kind === "file") return undefined;
  const accepted: readonly MediaKind[] = kind === "image" ? IMAGE_KINDS : ["mp4"];
  return accepted.includes(found) ? undefined : `file is ${found}, which does not match ${kind}`;
}

/**
 * The body of a response, read while it arrives. A declared or counted size above the limit stops the read, so a
 * large file is never held in memory. A redirect is refused: the URL must serve the file itself.
 */
async function downloadBounded(
  url: URL,
  limit: number,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: string }> {
  const tooLarge = { ok: false as const, error: `media is too large (limit ${limit} bytes)` };
  const response = await fetchImpl(url.href, { redirect: "manual", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (response.status >= 300 && response.status < 400) {
    return { ok: false, error: "media redirect refused: the URL must serve the file itself" };
  }
  if (!response.ok) return { ok: false, error: `media download failed: HTTP ${response.status}` };
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return tooLarge;
  if (response.body === null) return { ok: true, bytes: Buffer.alloc(0) };

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const result = await reader.read();
    if (result.done) break;
    total += result.value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return tooLarge;
    }
    chunks.push(Buffer.from(result.value));
  }
  return { ok: true, bytes: Buffer.concat(chunks) };
}
