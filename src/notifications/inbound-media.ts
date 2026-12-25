/**
 * Files that come with a chat message: Telegram photos and documents, Slack files and Discord attachments.
 * Off unless OMC_CHANNEL_MEDIA=1. A file is saved in the project inbox, <project>/.omc/inbox/<message id>/, with
 * owner-only modes, and the session gets one "[attachment: <path>]" part per saved file. A file over the limit is
 * not downloaded and gets "[attachment: too-large]". The file is untrusted: its name is reduced to a base name
 * and its bytes are never read into the prompt here.
 *
 * The attachment flow follows the idea of openclaw docs/channels/slack/media.md (MIT); no text or code is copied.
 */

import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

/** Most files taken from one message. */
export const INBOUND_MAX_FILES = 8;

const DEFAULT_MEDIA_MAX_MB = 20;
const MEGABYTE = 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const NAME_MAX_CHARS = 120;
const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([".ogg", ".oga", ".opus", ".mp3", ".m4a", ".wav", ".aac", ".flac"]);

/** True when OMC_CHANNEL_MEDIA=1 turns on files and locations in chat messages. */
export function channelMediaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_CHANNEL_MEDIA === "1";
}

/** The largest file taken, in bytes: mediaMaxMb megabytes, 20 when the config names none or a bad value. */
export function mediaLimitBytes(mediaMaxMb: number | undefined): number {
  const megabytes = mediaMaxMb !== undefined && Number.isFinite(mediaMaxMb) && mediaMaxMb > 0 ? mediaMaxMb : DEFAULT_MEDIA_MAX_MB;
  return megabytes * MEGABYTE;
}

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
export async function renderInboundParts(files: readonly InboundFile[], options: InboundOptions): Promise<string[]> {
  const parts: string[] = [];
  for (const file of files.slice(0, INBOUND_MAX_FILES)) {
    if (file.size !== undefined && file.size > options.maxBytes) {
      parts.push("[attachment: too-large]");
      continue;
    }
    if (isAudioFile(file)) {
      parts.push(...(await transcribeInbound(file, options)));
      continue;
    }
    const dest = uniquePath(options.inboxDir, safeFileName(file.name));
    try {
      mkdirSync(options.inboxDir, { recursive: true, mode: 0o700 });
      await file.download(dest, options.maxBytes);
      chmodSync(dest, 0o600);
      parts.push(`[attachment: ${dest}]`);
    } catch {
      rmSync(dest, { force: true });
      parts.push("[attachment: unavailable]");
    }
  }
  // Files past the limit are not saved; the session is told how many, so none goes missing without a word.
  if (files.length > INBOUND_MAX_FILES) parts.push(`[attachment: skipped ${files.length - INBOUND_MAX_FILES}]`);
  return parts;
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

const MAX_REDIRECTS = 5;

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

/** The headers of one request: the bot token only when the URL is a Slack file URL. */
function requestHeaders(url: string, botToken: string | undefined): Record<string, string> {
  return botToken !== undefined && isSlackFileUrl(url) ? { Authorization: `Bearer ${botToken}` } : {};
}

/**
 * GET a URL into `dest` with owner-only mode. The body is checked against `maxBytes` before it is written. Redirects are
 * followed here, not by fetch, so every hop gets its own headers: a hop off Slack carries no token.
 */
async function fetchToFile(url: string, dest: string, maxBytes: number, botToken: string | undefined): Promise<void> {
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  let current = url;
  let response = await fetch(current, { headers: requestHeaders(current, botToken), redirect: "manual", signal });
  for (let hops = 0; response.status >= 300 && response.status < 400; hops += 1) {
    const location = response.headers.get("location");
    if (location === null || hops === MAX_REDIRECTS) throw new Error(`HTTP ${response.status}`);
    current = new URL(location, current).toString();
    response = await fetch(current, { headers: requestHeaders(current, botToken), redirect: "manual", signal });
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  // A login page comes back as 200 HTML when the token lacks the scope; it is not the file.
  const type = response.headers.get("content-type") ?? "";
  const ext = extname(dest).toLowerCase();
  if (type.startsWith("text/html") && ext !== ".html" && ext !== ".htm") throw new Error("a web page, not the file");
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("file is larger than the limit");
  const bytes = await readCapped(response, maxBytes);
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  writeFileSync(dest, bytes, { mode: 0o600 });
}

/** The body of a response, read chunk by chunk. Once it runs past `maxBytes` the read stops and the body is cancelled. */
async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  if (response.body === null) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error("file is larger than the limit");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}
