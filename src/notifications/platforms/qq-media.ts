/**
 * Outbound media to a QQ chat. The file is fetched from an https URL in a bounded stream, its first bytes are checked
 * with the attachment classifier, and only a file of the requested kind is uploaded: `files` with the file type, then
 * a message of type 7 that carries the returned file_info. A voice message must be a WAV: the platform converts it
 * to SILK from `voice_wav_url`. Runs only with OMC_CHANNEL_MEDIA=1.
 */

import { classifyMedia, type MediaKind } from "../media-classify.js";
import type { NotificationResult } from "../types.js";
import { postQqApi, qqBotSettings, qqChatPath } from "./qqbot.js";

const MIB = 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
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
  url: string;
  kind: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

/** Sends one media file to a QQ chat. Every refusal is reported in the result, before the upload when it is about the file. */
export async function sendQqMedia(options: QqMediaOptions): Promise<NotificationResult> {
  const fail = (error: string): NotificationResult => ({ platform: "qqbot", success: false, error });
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (env.OMC_CHANNEL_MEDIA !== "1") return fail("QQ media is off: set OMC_CHANNEL_MEDIA=1");
  const kind = qqMediaKindOf(options.kind);
  if (kind === undefined) return fail("QQ media kind must be image, video, voice or file");
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    return fail("media URL is not a valid URL");
  }
  if (url.protocol !== "https:") return fail("media URL must be https");
  const filesPath = qqChatPath(options.chat, "files");
  const messagesPath = qqChatPath(options.chat, "messages");
  if (filesPath === null || messagesPath === null) return fail("chat must be c2c:<openid> or group:<openid>");
  const settings = qqBotSettings(env);
  if (!settings.appId || !settings.clientSecret) return fail("OMC_QQBOT_APP_ID and OMC_QQBOT_CLIENT_SECRET must be set");

  const downloaded = await downloadBounded(url, qqMediaLimitBytes(kind), fetchImpl);
  if (!downloaded.ok) return fail(downloaded.error);
  const problem = kindProblem(kind, classifyMedia(downloaded.bytes.subarray(0, 12)));
  if (problem !== undefined) return fail(problem);

  const upload = kind === "voice"
    ? { file_type: QQ_MEDIA_TYPE.voice, voice_wav_url: url.href, srv_send_msg: false }
    : { file_type: QQ_MEDIA_TYPE[kind], url: url.href, srv_send_msg: false };
  try {
    const uploaded = (await postQqApi({ ...settings, appId: settings.appId, clientSecret: settings.clientSecret }, filesPath, upload, fetchImpl)) as
      | { file_info?: unknown }
      | null;
    if (typeof uploaded?.file_info !== "string") return fail("QQ Bot upload returned no file_info");
    await postQqApi(
      { ...settings, appId: settings.appId, clientSecret: settings.clientSecret },
      messagesPath,
      { msg_type: 7, media: { file_info: uploaded.file_info } },
      fetchImpl,
    );
  } catch (error) {
    return fail(`QQ Bot media send failed: ${String(error)}`);
  }
  return { platform: "qqbot", success: true };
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
 * large file is never held in memory.
 */
async function downloadBounded(
  url: URL,
  limit: number,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; bytes: Buffer } | { ok: false; error: string }> {
  const tooLarge = { ok: false as const, error: `media is too large (limit ${limit} bytes)` };
  const response = await fetchImpl(url.href, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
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
