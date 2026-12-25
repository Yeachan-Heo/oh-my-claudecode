/**
 * Files of a chat message that are fetched after the webhook has answered. A webhook route parses a message without
 * touching its files: their descriptions ride on the message object into the durable queue, and the adapter's
 * beforePrompt hook fetches, classifies and transcribes them once the sender is checked again. A marker written by the
 * first render keeps a redelivered message from fetching its files twice.
 *
 * Shared by the platforms with deferred media: deferInboundMedia (route side) and renderDeferredMedia (queue side).
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { InboundMessage } from "../inbound-router.js";
import { AttachmentTooLargeError, messageText, renderInboundParts, type InboundFile } from "../inbound-media.js";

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

const MARKER = ".rendered.json";

/** Attaches the deferred files to a parsed message. Nothing is fetched here. */
export function deferInboundMedia<T extends InboundMessage>(
  message: T,
  media: DeferredMedia,
): T & { deferredMedia: DeferredMedia } {
  return { ...message, deferredMedia: media };
}

/** The deferred files of a message, or undefined when it has none or the stored shape is not valid. */
export function deferredMediaOf(message: InboundMessage): DeferredMedia | undefined {
  const value = (message as { deferredMedia?: unknown }).deferredMedia;
  if (typeof value !== "object" || value === null) return undefined;
  const { typed, files } = value as { typed?: unknown; files?: unknown };
  if (typeof typed !== "string" || !Array.isArray(files) || !files.every(isDeferredFile)) return undefined;
  return { typed, files };
}

function isDeferredFile(value: unknown): value is DeferredFile {
  if (typeof value !== "object" || value === null) return false;
  const file = value as Record<string, unknown>;
  return (
    typeof file.name === "string" &&
    typeof file.url === "string" &&
    typeof file.bot === "boolean" &&
    (file.mime === undefined || typeof file.mime === "string")
  );
}

/**
 * Fetches, classifies and transcribes the deferred files of one message, then sets the message text. Returns false when
 * the sender is no longer allowed, before any file is fetched, so the caller drops the message. Never throws: a file
 * that fails is left as "[attachment: unavailable]". A message whose marker matches its chat and id keeps the parts of
 * the first render and fetches nothing.
 */
export async function renderDeferredMedia(message: InboundMessage, options: RenderDeferredOptions): Promise<boolean> {
  const media = deferredMediaOf(message);
  if (media === undefined) return true;
  if (!options.allowed(message.senderId)) return false;
  if (!options.enabled) {
    message.text = messageText(media.typed, 0, []);
    return true;
  }
  const marker = join(options.folder, MARKER);
  let parts = readMarker(marker, message);
  if (parts === undefined) {
    // A folder without a marker is left by an interrupted render. It is removed first, so no file gets a -2 copy.
    rmSync(options.folder, { recursive: true, force: true });
    const files: InboundFile[] = media.files.map((file) => ({
      name: file.name,
      mime: file.mime,
      download: (dest, maxBytes) => options.download(file, dest, maxBytes),
    }));
    parts = await renderInboundParts(files, {
      inboxDir: options.folder,
      maxBytes: options.maxBytes,
      maxVoiceChars: options.maxVoiceChars,
      transcribe: options.transcribe,
    }).catch(() => media.files.map(() => "[attachment: unavailable]"));
    writeMarker(marker, options.folder, message, parts);
  }
  message.text = messageText(media.typed, media.files.length, parts);
  return true;
}

function readMarker(marker: string, message: InboundMessage): string[] | undefined {
  let value: { chat?: unknown; messageId?: unknown; parts?: unknown };
  try {
    value = JSON.parse(readFileSync(marker, "utf-8")) as typeof value;
  } catch {
    return undefined;
  }
  const { parts } = value;
  const sameMessage = value.chat === message.chat && value.messageId === message.messageId;
  if (!sameMessage || !Array.isArray(parts) || !parts.every((part) => typeof part === "string")) return undefined;
  return parts as string[];
}

function writeMarker(marker: string, folder: string, message: InboundMessage, parts: string[]): void {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(`${marker}.tmp`, JSON.stringify({ chat: message.chat, messageId: message.messageId, parts }), { mode: 0o600 });
    renameSync(`${marker}.tmp`, marker);
  } catch {
    // Without a marker the next delivery renders again; the folder is removed first, so nothing is kept twice.
  }
}

/**
 * Writes a download to `dest` with owner-only mode. The declared length is checked first, then the body is read in
 * chunks and cut off as soon as it passes `maxBytes`; nothing is written in that case.
 */
export async function streamToFile(response: Response, dest: string, maxBytes: number): Promise<void> {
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
  writeFileSync(dest, Buffer.concat(chunks), { mode: 0o600 });
}
