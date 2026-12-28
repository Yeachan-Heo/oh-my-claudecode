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

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { readMediaKind } from "./media-classify.js";

/** Most files taken from one message. */
export const INBOUND_MAX_FILES = 5;

const DEFAULT_MEDIA_MAX_MB = 20;
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const MEGABYTE = 1024 * 1024;
/** Time allowed for one attachment download: a total limit for HTTP downloads, an idle limit for Telegram. */
export const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 30_000;
const NAME_MAX_CHARS = 120;
const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([".ogg", ".oga", ".opus", ".mp3", ".m4a", ".wav", ".aac", ".flac"]);
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** Hosts a file may be downloaded from. Telegram files come from api.telegram.org through telegram-voice. */
const ALLOWED_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
  "files.slack.com",
]);

/** True when OMC_CHANNEL_MEDIA=1 turns on files and locations in chat messages. */
export function channelMediaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_CHANNEL_MEDIA === "1";
}

/** The largest file taken, in bytes: mediaMaxMb megabytes, 20 when the config names none or a bad value. */
export function mediaLimitBytes(mediaMaxMb: number | undefined): number {
  const megabytes = mediaMaxMb !== undefined && Number.isFinite(mediaMaxMb) && mediaMaxMb > 0 ? mediaMaxMb : DEFAULT_MEDIA_MAX_MB;
  return megabytes * MEGABYTE;
}

/** Thrown by a download that passes its limit, before or during the transfer. */
export class AttachmentTooLargeError extends Error {
  constructor() {
    super("file is larger than the limit");
    this.name = "AttachmentTooLargeError";
  }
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
export function attachmentPlaceholder(text: string, fileCount: number): string {
  return text === "" && fileCount > 0 ? `[user sent ${fileCount} attachment(s)]` : text;
}

/**
 * The text that goes before the parts of a message: its own text, or the placeholder when it has none and carries files.
 * A message whose audio became a transcript keeps no placeholder: the transcript is its text.
 */
export function messageLead(text: string, fileCount: number, parts: readonly string[]): string {
  const hasTranscript = parts.some((part) => part.startsWith("[voice"));
  return hasTranscript ? text : attachmentPlaceholder(text, fileCount);
}

/** The whole text of a message with files: its lead, then the parts that name them. */
export function messageText(text: string, fileCount: number, parts: readonly string[]): string {
  return [messageLead(text, fileCount, parts), ...parts].filter((part) => part !== "").join(" ");
}

/**
 * Saves the files of one message and returns the pane parts that name them, in order. An audio file is not kept: it
 * is transcribed and its text is returned as "[voice] <text>". A file that fails to download leaves no partial file
 * and gets "[attachment: unavailable]"; a file of an unknown type gets "[attachment: type not recognized]".
 */
export async function renderInboundParts(files: readonly InboundFile[], options: InboundOptions): Promise<string[]> {
  const parts: string[] = [];
  for (const file of files.slice(0, INBOUND_MAX_FILES)) {
    const limit = limitBytes(file, options);
    if (file.size !== undefined && file.size > limit) {
      parts.push(skippedTooLarge(limit));
      continue;
    }
    if (isAudioFile(file)) {
      parts.push(...(await transcribeInbound(file, options)));
      continue;
    }
    const dest = uniquePath(options.inboxDir, safeFileName(file.name));
    try {
      mkdirSync(options.inboxDir, { recursive: true, mode: 0o700 });
      await file.download(dest, limit);
      if (readMediaKind(dest) === null) {
        rmSync(dest, { force: true });
        parts.push("[attachment: type not recognized]");
        continue;
      }
      chmodSync(dest, 0o600);
      parts.push(`[attachment: ${dest}]`);
    } catch (error) {
      rmSync(dest, { force: true });
      parts.push(error instanceof AttachmentTooLargeError ? skippedTooLarge(limit) : "[attachment: unavailable]");
    }
  }
  // Files past the limit are not saved; the session is told how many, so none goes missing without a word.
  if (files.length > INBOUND_MAX_FILES) parts.push(`[attachment: skipped ${files.length - INBOUND_MAX_FILES}]`);
  removeIfEmpty(options.inboxDir);
  return parts;
}

/** A message whose files were all rejected leaves no empty inbox directory behind. */
function removeIfEmpty(dir: string): void {
  try {
    rmdirSync(dir);
  } catch {
    // Never created, or it holds saved files.
  }
}

/** The largest size taken for a file: 8 MiB for an image (never above the configured limit), else the configured limit. */
function limitBytes(file: InboundFile, options: InboundOptions): number {
  return isImageFile(file) ? Math.min(IMAGE_MAX_BYTES, options.maxBytes) : options.maxBytes;
}

function skippedTooLarge(limit: number): string {
  return `[attachment: skipped: too large (limit ${limit})]`;
}

function isImageFile(file: InboundFile): boolean {
  return file.mime?.startsWith("image/") === true || IMAGE_EXTENSIONS.has(extname(file.name).toLowerCase());
}

/** Audio by MIME type or by extension: such a file is transcribed, not saved. */
function isAudioFile(file: InboundFile): boolean {
  return file.mime?.startsWith("audio/") === true || AUDIO_EXTENSIONS.has(extname(file.name).toLowerCase());
}

/** Downloads an audio file into a temporary directory, transcribes it and removes the directory. */
async function transcribeInbound(file: InboundFile, options: InboundOptions): Promise<string[]> {
  const workDir = mkdtempSync(join(tmpdir(), "omc-channel-audio-"));
  try {
    const audioPath = join(workDir, `audio${extname(safeFileName(file.name)).toLowerCase()}`);
    await file.download(audioPath, options.maxBytes);
    const text = await options.transcribe(audioPath);
    return text === "" ? [] : [`[voice] ${text.slice(0, options.maxVoiceChars)}`];
  } catch {
    return ["[voice: unavailable]"];
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/** Device names Windows refuses as file names, with or without an extension (`NUL.txt` too). */
const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * The base name of a platform file name, limited to letters, digits, dots, dashes and underscores. A name that
 * starts with a dot gets no leading dot, so the file is never hidden.
 */
export function safeFileName(name: string): string {
  const base = basename(name.replace(/\\/g, "/"))
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "");
  if (base === "") return "file";
  const device = base.includes(".") ? base.slice(0, base.indexOf(".")) : base;
  const named = WINDOWS_RESERVED_NAME.test(device) ? `_${base}` : base;
  if (named.length <= NAME_MAX_CHARS) return named;
  // The extension is cut to a quarter of the limit first, so the stem keeps room for the rest of the name.
  const ext = extname(named).slice(0, NAME_MAX_CHARS / 4);
  const stem = named.slice(0, named.length - extname(named).length);
  return `${stem.slice(0, NAME_MAX_CHARS - ext.length)}${ext}`;
}

/** `dir/name`, or `dir/name-2`, `dir/name-3`... when a file of that name is already there. */
function uniquePath(dir: string, name: string): string {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = join(dir, name);
  for (let index = 2; existsSync(candidate); index += 1) {
    candidate = join(dir, `${stem}-${index}${ext}`);
  }
  return candidate;
}

/** Discord attachment as the message object gives it. */
export interface DiscordAttachment {
  id: string;
  filename: string;
  size?: number;
  url: string;
  content_type?: string;
}

/** Discord attachments as inbound files. Their CDN links need no token. */
export function discordInboundFiles(attachments: readonly DiscordAttachment[]): InboundFile[] {
  return attachments.map((attachment) => ({
    name: attachment.filename,
    mime: attachment.content_type,
    size: attachment.size,
    download: (dest, maxBytes) => fetchToFile(attachment.url, dest, maxBytes, undefined),
  }));
}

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
export function slackInboundFiles(files: readonly SlackFile[], botToken: string): InboundFile[] {
  return files
    .filter((file): file is SlackFile & { url_private_download: string } => typeof file.url_private_download === "string")
    .map((file) => ({
      name: file.name,
      mime: file.mimetype,
      size: file.size,
      download: (dest, maxBytes) =>
        isSlackFileUrl(file.url_private_download)
          ? fetchToFile(file.url_private_download, dest, maxBytes, botToken)
          : Promise.reject(new Error("not a Slack file URL")),
    }));
}

/** True for an https URL on slack.com or one of its subdomains: the only URLs the bot token is sent to. */
function isSlackFileUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && (parsed.hostname === "slack.com" || parsed.hostname.endsWith(".slack.com"));
}

/** Redirects one download may follow. */
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** The URL as a download target: https on an allowed host. Throws before any request otherwise. */
function allowedDownloadUrl(url: string): URL {
  const target = new URL(url);
  if (target.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(target.hostname)) {
    throw new Error("download host is not allowed");
  }
  return target;
}

/**
 * GET that follows redirects by hand: every hop must pass allowedDownloadUrl, and the headers (the Slack bot token) go
 * only to the host of the first URL. One time limit covers all hops.
 */
async function fetchFollowingRedirects(url: string, headers: Record<string, string>): Promise<Response> {
  const origin = allowedDownloadUrl(url);
  const signal = AbortSignal.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS);
  let target = origin;
  for (let redirects = 0; ; redirects += 1) {
    const sent = target.hostname === origin.hostname ? headers : {};
    const response = await fetch(target.href, { headers: sent, redirect: "manual", signal });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (location === null || redirects === MAX_REDIRECTS) throw new Error("download redirects too often");
    target = allowedDownloadUrl(new URL(location, target).href);
  }
}

/**
 * GET a URL into `dest` with owner-only mode. The URL and every redirect target must be https on an allowed host. The
 * body is cut off as soon as it passes `maxBytes`, and nothing is written in that case.
 */
async function fetchToFile(url: string, dest: string, maxBytes: number, botToken: string | undefined): Promise<void> {
  const response = await fetchFollowingRedirects(url, botToken === undefined ? {} : { Authorization: `Bearer ${botToken}` });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // A login page comes back as 200 HTML when the token lacks the scope; it is not the file.
  const type = response.headers.get("content-type") ?? "";
  const ext = extname(dest).toLowerCase();
  if (type.startsWith("text/html") && ext !== ".html" && ext !== ".htm") throw new Error("a web page, not the file");
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new AttachmentTooLargeError();
  }
  if (!response.body) throw new Error("download has no body");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new AttachmentTooLargeError();
    }
    chunks.push(Buffer.from(value));
  }
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  writeFileSync(dest, Buffer.concat(chunks), { mode: 0o600 });
}
