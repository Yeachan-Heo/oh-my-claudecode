/**
 * Files that come with a chat message: Telegram photos and documents, Slack files and Discord attachments.
 * Off unless OMC_CHANNEL_MEDIA=1. A file is saved in the project inbox, <project>/.omc/inbox/<message id>/, with
 * owner-only modes, and the session gets one "[attachment: <path>]" part per saved file. The file is untrusted: its
 * name is reduced to a base name, its bytes must match a known type (media-classify.ts) before it is kept, and its
 * bytes are never read into the prompt here.
 *
 * Limits: at most 5 files per message; an image is at most 8 MiB, any other file at most mediaMaxMb (default 20 MB).
 * Discord and Slack downloads go only to their own hosts over https, and a download is cut off as soon as it passes
 * its limit. The downloads of one message share 120 s, and a download that a retry can fix is tried three times. A
 * message without text that carries files gets "[user sent N attachment(s)]" in place of the text.
 *
 * The attachment flow follows the idea of openclaw docs/channels/slack/media.md (MIT); no text or code is copied.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { INBOUND_MAX_FILES, MEGABYTE, readDocumentKind, readMediaKind } from "./media-classify.js";

export { INBOUND_MAX_FILES };

const DEFAULT_MEDIA_MAX_MB = 20;
const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
/** Time allowed for one attachment download: a total limit for HTTP downloads, an idle limit for Telegram. */
export const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 30_000;
/** Time allowed for all the downloads of one message. Transcription is not part of it. */
const MESSAGE_DOWNLOAD_TIMEOUT_MS = 120_000;
/** Tries for one download, and the pauses before the second and the third. */
const DOWNLOAD_ATTEMPTS = 3;
const RETRY_PAUSES_MS: readonly number[] = [500, 1500];
/** The status in an HTTP error message, such as "HTTP 503". */
const HTTP_STATUS = /HTTP (\d{3})/;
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

/**
 * Thrown by a download that a retry cannot fix: a host or redirect that is refused, or a page that is not the file.
 * It is never retried.
 */
export class AttachmentRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttachmentRefusedError";
  }
}

/** One file of a message, as the platform describes it. */
export interface InboundFile {
  /** Name as the platform gives it. It is reduced to a base name before it is used on disk. */
  name: string;
  mime?: string;
  /** Size the platform reports before the download, when it does. */
  size?: number;
  /**
   * Writes the file to `dest`. Throws AttachmentTooLargeError when the file is larger than `maxBytes`, and
   * AttachmentRefusedError for a download that a retry cannot fix. Stops when `signal` aborts.
   */
  download(dest: string, maxBytes: number, signal?: AbortSignal): Promise<void>;
}

export interface InboundOptions {
  /** The message's inbox directory. It is created with owner-only mode when the first file is saved. */
  inboxDir: string;
  /** Largest file that is not an image, in bytes. */
  maxBytes: number;
  /** Leaves audio out: it is neither downloaded nor transcribed, and gets "[attachment: omitted]". */
  skipAudio?: boolean;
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
 * and gets "[attachment: unavailable]"; a file of an unknown type gets "[attachment: type not recognized]". The
 * downloads of the message share one time limit. Transcription runs after it, so it is not limited.
 */
export async function renderInboundParts(files: readonly InboundFile[], options: InboundOptions): Promise<string[]> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), MESSAGE_DOWNLOAD_TIMEOUT_MS);
  const taken: Array<string | DownloadedAudio> = [];
  try {
    for (const file of files.slice(0, INBOUND_MAX_FILES)) {
      taken.push(await takeFile(file, options, deadline.signal));
    }
  } finally {
    clearTimeout(timer);
  }
  // Files past the limit are not saved; the session is told how many, so none goes missing without a word.
  if (files.length > INBOUND_MAX_FILES) taken.push(`[attachment: skipped ${files.length - INBOUND_MAX_FILES}]`);
  removeIfEmpty(options.inboxDir);
  const parts: string[] = [];
  for (const item of taken) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const text = await transcribeAudio(item, options);
    if (text !== "") parts.push(text);
  }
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

/** An audio file downloaded into its own directory, to be transcribed once the time limit is over. */
interface DownloadedAudio {
  workDir: string;
  audioPath: string;
}

/** The part of one file, or the downloaded audio that is transcribed later. */
async function takeFile(file: InboundFile, options: InboundOptions, signal: AbortSignal): Promise<string | DownloadedAudio> {
  if (isAudioFile(file) && options.skipAudio === true) return "[attachment: omitted]";
  const limit = limitBytes(file, options);
  if (file.size !== undefined && file.size > limit) return skippedTooLarge(limit);
  if (isAudioFile(file)) return downloadAudio(file, options, signal);
  return saveFile(file, limit, options, signal);
}

/** Downloads a file that is kept in the inbox and returns its part. */
async function saveFile(file: InboundFile, limit: number, options: InboundOptions, signal: AbortSignal): Promise<string> {
  const dest = uniquePath(options.inboxDir, safeFileName(file.name));
  try {
    mkdirSync(options.inboxDir, { recursive: true, mode: 0o700 });
    await downloadWithRetries(file, dest, limit, signal);
    if (readMediaKind(dest) === null && readDocumentKind(dest, file.name) === null) {
      rmSync(dest, { force: true });
      return "[attachment: type not recognized]";
    }
    chmodSync(dest, 0o600);
    return `[attachment: ${dest}]`;
  } catch (error) {
    rmSync(dest, { force: true });
    return error instanceof AttachmentTooLargeError ? skippedTooLarge(limit) : "[attachment: unavailable]";
  }
}

/** Downloads an audio file into a temporary directory. A failure gets "[voice: unavailable]" and no directory. */
async function downloadAudio(file: InboundFile, options: InboundOptions, signal: AbortSignal): Promise<DownloadedAudio | string> {
  const workDir = mkdtempSync(join(tmpdir(), "omc-channel-audio-"));
  const audioPath = join(workDir, `audio${extname(safeFileName(file.name)).toLowerCase()}`);
  try {
    await downloadWithRetries(file, audioPath, options.maxBytes, signal);
    return { workDir, audioPath };
  } catch {
    rmSync(workDir, { recursive: true, force: true });
    return "[voice: unavailable]";
  }
}

/** Transcribes a downloaded audio file and removes its directory. The text is empty when nothing was said. */
async function transcribeAudio(audio: DownloadedAudio, options: InboundOptions): Promise<string> {
  try {
    const text = await options.transcribe(audio.audioPath);
    return text === "" ? "" : `[voice] ${text.slice(0, options.maxVoiceChars)}`;
  } catch {
    return "[voice: unavailable]";
  } finally {
    rmSync(audio.workDir, { recursive: true, force: true });
  }
}

/**
 * Downloads `file` to `dest`: up to DOWNLOAD_ATTEMPTS tries, with a pause before each retry, all within the time limit
 * that `signal` carries. A failure a retry cannot fix, or the end of the time limit, is thrown at once. A partial file is
 * removed before each retry.
 */
async function downloadWithRetries(file: InboundFile, dest: string, maxBytes: number, signal: AbortSignal): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await attemptDownload(file, dest, maxBytes, signal);
      return;
    } catch (error) {
      rmSync(dest, { force: true });
      if (signal.aborted || attempt === DOWNLOAD_ATTEMPTS || !isRetryable(error)) throw error;
      await pause(RETRY_PAUSES_MS[attempt - 1], signal);
    }
  }
}

/**
 * One try. It settles as soon as `signal` aborts, even when the download ignores the signal. A file that such a download
 * writes after that point is removed.
 */
function attemptDownload(file: InboundFile, dest: string, maxBytes: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(timeLimitReached());
  const work = file.download(dest, maxBytes, signal);
  return untilAborted(work, signal).catch((error: unknown) => {
    if (signal.aborted) void work.then(() => removeLeftover(dest), () => removeLeftover(dest));
    throw error;
  });
}

/** `work` settles with its own result, or rejects as soon as `signal` aborts. The abort listener is removed either way. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(timeLimitReached());
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(timeLimitReached());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/** Waits `ms`, or rejects when `signal` aborts first. The timer is cleared either way. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(() => resolve(), ms);
  });
  return untilAborted(waited, signal).finally(() => clearTimeout(timer));
}

function timeLimitReached(): Error {
  return new Error("download time limit reached");
}

/** Removes a file that a download left behind after the time limit. A failure to remove it is not reported. */
function removeLeftover(dest: string): void {
  try {
    rmSync(dest, { force: true });
  } catch {
    // Nothing more can be done about a file that cannot be removed.
  }
}

/** False for a failure that a retry cannot fix: too large, refused, or an HTTP 4xx other than 408 and 429. */
function isRetryable(error: unknown): boolean {
  if (error instanceof AttachmentTooLargeError || error instanceof AttachmentRefusedError) return false;
  const status = Number(HTTP_STATUS.exec(error instanceof Error ? error.message : "")?.[1]);
  return !(status >= 400 && status < 500 && status !== 408 && status !== 429);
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
    download: (dest, maxBytes, signal) => fetchToFile(attachment.url, dest, maxBytes, undefined, signal),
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
      download: (dest, maxBytes, signal) =>
        isSlackFileUrl(file.url_private_download)
          ? fetchToFile(file.url_private_download, dest, maxBytes, botToken, signal)
          : Promise.reject(new AttachmentRefusedError("not a Slack file URL")),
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
    throw new AttachmentRefusedError("download host is not allowed");
  }
  return target;
}

/**
 * GET that follows redirects by hand: every hop must pass allowedDownloadUrl, and the headers (the Slack bot token) go
 * only to the host of the first URL. One time limit covers all hops, and so does `signal` when the caller gives one.
 */
async function fetchFollowingRedirects(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<Response> {
  const origin = allowedDownloadUrl(url);
  const limit = AbortSignal.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS);
  const aborts = signal === undefined ? limit : AbortSignal.any([limit, signal]);
  let target = origin;
  for (let redirects = 0; ; redirects += 1) {
    const sent = target.hostname === origin.hostname ? headers : {};
    const response = await fetch(target.href, { headers: sent, redirect: "manual", signal: aborts });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (location === null || redirects === MAX_REDIRECTS) throw new AttachmentRefusedError("download redirects too often");
    target = allowedDownloadUrl(new URL(location, target).href);
  }
}

/**
 * GET a URL into `dest` with owner-only mode. The URL and every redirect target must be https on an allowed host. The
 * body is cut off as soon as it passes `maxBytes`, and nothing is written in that case.
 */
async function fetchToFile(
  url: string,
  dest: string,
  maxBytes: number,
  botToken: string | undefined,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetchFollowingRedirects(
    url,
    botToken === undefined ? {} : { Authorization: `Bearer ${botToken}` },
    signal,
  );
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // A login page comes back as 200 HTML when the token lacks the scope; it is not the file.
  const type = response.headers.get("content-type") ?? "";
  const ext = extname(dest).toLowerCase();
  if (type.startsWith("text/html") && ext !== ".html" && ext !== ".htm") throw new AttachmentRefusedError("a web page, not the file");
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
