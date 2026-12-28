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
const AUDIO_EXTENSIONS = new Set([".ogg", ".oga", ".opus", ".mp3", ".m4a", ".wav", ".aac", ".flac"]);
/** True when OMC_CHANNEL_MEDIA=1 turns on files and locations in chat messages. */
export function channelMediaEnabled(env = process.env) {
    return env.OMC_CHANNEL_MEDIA === "1";
}
/** The largest file taken, in bytes: mediaMaxMb megabytes, 20 when the config names none or a bad value. */
export function mediaLimitBytes(mediaMaxMb) {
    const megabytes = mediaMaxMb !== undefined && Number.isFinite(mediaMaxMb) && mediaMaxMb > 0 ? mediaMaxMb : DEFAULT_MEDIA_MAX_MB;
    return megabytes * MEGABYTE;
}
/**
 * Saves the files of one message and returns the pane parts that name them, in order. An audio file is not kept: it
 * is transcribed and its text is returned as "[voice] <text>". A file that fails to download leaves no partial file
 * and gets "[attachment: unavailable]".
 */
export async function renderInboundParts(files, options) {
    const parts = [];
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
        }
        catch {
            rmSync(dest, { force: true });
            parts.push("[attachment: unavailable]");
        }
    }
    // Files past the limit are not saved; the session is told how many, so none goes missing without a word.
    if (files.length > INBOUND_MAX_FILES)
        parts.push(`[attachment: skipped ${files.length - INBOUND_MAX_FILES}]`);
    return parts;
}
/** Audio by MIME type or by extension: such a file is transcribed, not saved. */
function isAudioFile(file) {
    return file.mime?.startsWith("audio/") === true || AUDIO_EXTENSIONS.has(extname(file.name).toLowerCase());
}
/** Downloads an audio file into a temporary directory, transcribes it and removes the directory. */
async function transcribeInbound(file, options) {
    const workDir = mkdtempSync(join(tmpdir(), "omc-channel-audio-"));
    try {
        const audioPath = join(workDir, `audio${extname(safeFileName(file.name)).toLowerCase()}`);
        await file.download(audioPath, options.maxBytes);
        const text = await options.transcribe(audioPath);
        return text === "" ? [] : [`[voice] ${text.slice(0, options.maxVoiceChars)}`];
    }
    catch {
        return ["[voice: unavailable]"];
    }
    finally {
        rmSync(workDir, { recursive: true, force: true });
    }
}
/**
 * The base name of a platform file name, limited to letters, digits, dots, dashes and underscores. A name that
 * starts with a dot gets no leading dot, so the file is never hidden.
 */
export function safeFileName(name) {
    const base = basename(name.replace(/\\/g, "/"))
        .replace(/[^A-Za-z0-9._-]+/g, "_")
        .replace(/^\.+/, "");
    const clipped = base.length > NAME_MAX_CHARS ? `${base.slice(0, NAME_MAX_CHARS - extname(base).length)}${extname(base)}` : base;
    return clipped === "" ? "file" : clipped;
}
/** `dir/name`, or `dir/name-2`, `dir/name-3`... when a file of that name is already there. */
function uniquePath(dir, name) {
    const ext = extname(name);
    const stem = name.slice(0, name.length - ext.length);
    let candidate = join(dir, name);
    for (let index = 2; existsSync(candidate); index += 1) {
        candidate = join(dir, `${stem}-${index}${ext}`);
    }
    return candidate;
}
/** Discord attachments as inbound files. Their CDN links need no token. */
export function discordInboundFiles(attachments) {
    return attachments.map((attachment) => ({
        name: attachment.filename,
        mime: attachment.content_type,
        size: attachment.size,
        download: (dest, maxBytes) => fetchToFile(attachment.url, dest, maxBytes, {}),
    }));
}
/** Slack files as inbound files, downloaded with the bot token. */
export function slackInboundFiles(files, botToken) {
    return files
        .filter((file) => typeof file.url_private_download === "string")
        .map((file) => ({
        name: file.name,
        mime: file.mimetype,
        size: file.size,
        download: (dest, maxBytes) => fetchToFile(file.url_private_download, dest, maxBytes, { Authorization: `Bearer ${botToken}` }),
    }));
}
/** GET a URL into `dest` with owner-only mode. The body is checked against `maxBytes` before it is written. */
async function fetchToFile(url, dest, maxBytes, headers) {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok)
        throw new Error(`HTTP ${response.status}`);
    // A login page comes back as 200 HTML when the token lacks the scope; it is not the file.
    const type = response.headers.get("content-type") ?? "";
    const ext = extname(dest).toLowerCase();
    if (type.startsWith("text/html") && ext !== ".html" && ext !== ".htm")
        throw new Error("a web page, not the file");
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes)
        throw new Error("file is larger than the limit");
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes)
        throw new Error("file is larger than the limit");
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, bytes, { mode: 0o600 });
}
