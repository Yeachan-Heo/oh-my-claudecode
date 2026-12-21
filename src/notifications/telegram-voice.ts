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

import { spawn } from "child_process";
import { request as httpsRequest } from "https";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { NotificationResult, TelegramNotificationConfig } from "./types.js";
import { sendTelegramVoice } from "./dispatcher.js";
import { readVoiceConfig } from "../voice/config.js";
import { speechText } from "../voice/speech-text.js";
import { AttachmentTooLargeError } from "./inbound-media.js";
import { engineEnv, synthesizeToFile } from "../voice/tts.js";
import type { VoiceOrigin } from "./reply-listener.js";

/** Longest incoming voice message that is transcribed. */
export const VOICE_MAX_SECONDS = 120;
/** Largest incoming voice message, in bytes, that is downloaded (Bot API getFile limit). */
export const VOICE_MAX_BYTES = 20 * 1024 * 1024;
/** A voice reply is sent only this long after the last incoming voice message. */
export const VOICE_REPLY_WINDOW_MS = 10 * 60_000;

const FFMPEG_TIMEOUT_MS = 60_000;
const HTTP_TIMEOUT_MS = 10_000;

/**
 * True when the incoming voice message that opened the window was delivered to `sessionId` at most
 * VOICE_REPLY_WINDOW_MS before `now`. Another session's voice message does not open it.
 */
export function voiceReplyWindowOpen(origin: VoiceOrigin | null | undefined, sessionId: string, now: number = Date.now()): boolean {
  if (!origin || origin.sessionId !== sessionId) return false;
  const at = Date.parse(origin.at);
  return Number.isFinite(at) && now >= at && now - at <= VOICE_REPLY_WINDOW_MS;
}

/** Runs ffmpeg with the given arguments after the fixed options. Rejects with the reason; a missing binary is named. */
export function runFfmpeg(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
      env: engineEnv(env),
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 500) stderr += chunk;
    });
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(new Error(`ffmpeg passed the time limit of ${FFMPEG_TIMEOUT_MS} ms`));
    }, FFMPEG_TIMEOUT_MS);
    child.on("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      finish(new Error(code === "ENOENT" ? "ffmpeg is not installed" : `ffmpeg failed to start (${code ?? "unknown"})`));
    });
    child.on("close", (code) => {
      if (code === 0) finish(null);
      else finish(new Error(`ffmpeg exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`));
    });
  });
}

/** GET on api.telegram.org over IPv4, the response body capped at `maxBytes`. `timeoutMs` is the socket idle timeout. */
function telegramGet(path: string, maxBytes: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      { hostname: "api.telegram.org", path, method: "GET", family: 4, timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy();
            reject(new AttachmentTooLargeError());
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve(Buffer.concat(chunks));
          else reject(new Error(`Telegram answered HTTP ${res.statusCode}`));
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });
    req.end();
  });
}

/**
 * Downloads an incoming file to `destPath` with owner-only permissions. The Bot API path with the token is built
 * here and never appears in an error message. `maxBytes` is the largest file taken (the Bot API serves files up to 20 MB).
 * `timeoutMs` is the socket idle timeout of each request.
 */
export async function downloadTelegramFile(
  botToken: string,
  fileId: string,
  destPath: string,
  maxBytes: number = VOICE_MAX_BYTES,
  timeoutMs: number = HTTP_TIMEOUT_MS,
): Promise<void> {
  const info = JSON.parse(
    (await telegramGet(`/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`, 64 * 1024, timeoutMs)).toString("utf8"),
  ) as { ok?: boolean; result?: { file_path?: unknown; file_size?: unknown } };
  const filePath = info.result?.file_path;
  if (!info.ok || typeof filePath !== "string") throw new Error("Telegram getFile returned no file path");
  if (typeof info.result?.file_size === "number" && info.result.file_size > maxBytes) {
    throw new AttachmentTooLargeError();
  }
  const body = await telegramGet(`/file/bot${botToken}/${filePath}`, maxBytes, timeoutMs);
  writeFileSync(destPath, body, { mode: 0o600 });
}

/**
 * Renders a reply as a voice note and sends it as a reply to `replyTo`. The text is the already redacted
 * last assistant message. It is turned into speech the same way as the local Stop speech (speechText), and read
 * in the voice saved by `omc voice set`. Throws when the speech or the conversion fails (ffmpeg missing included);
 * the caller logs the reason.
 */
export async function sendVoiceReply(
  config: TelegramNotificationConfig,
  text: string,
  replyTo: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<NotificationResult> {
  const speech = await speechText(text, env.OMC_VOICE_LANG?.trim() || "en", { env });
  if (speech === "") return { platform: "telegram", success: false, error: "nothing to say" };
  const workDir = mkdtempSync(join(tmpdir(), "omc-voice-reply-"));
  try {
    const wavPath = join(workDir, "reply.wav");
    const oggPath = join(workDir, "reply.ogg");
    const voiceId = readVoiceConfig().voiceId;
    await synthesizeToFile(speech, wavPath, { env, voice: typeof voiceId === "string" ? voiceId : "" });
    await runFfmpeg(["-i", wavPath, "-c:a", "libopus", "-b:a", "32k", "-ac", "1", oggPath], env);
    return await sendTelegramVoice(config, { oggPath, replyTo });
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
