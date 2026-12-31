import { createHash, randomUUID } from "crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";

const REPLY_FILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Off unless OMC_REPLY_TEXT_FILE is exactly "1". Unset, "0" and any other value keep the old reply:
 * one line, cut at maxMessageLength, with no file written.
 */
export function replyTextFileEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_REPLY_TEXT_FILE === "1";
}

/** Removes the control characters (tab, LF and CR are kept) and the bidi override characters. */
export function stripControlChars(text: string): string {
  return text
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
}

/** Writes the whole reply with owner-only modes and returns its path. The same text gets the same file. */
export function saveReplyText(dir: string, text: string): string {
  const body = stripControlChars(text).replace(/\r\n|\r/g, "\n");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `reply-${createHash("sha256").update(body).digest("hex").slice(0, 16)}.txt`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  pruneOldReplies(dir);
  return file;
}

export function replyFilePart(path: string): string {
  return `[message: ${path}] The user's message is in this file. Read all of it before you answer.`;
}

/** Removes the reply files of `dir` older than 7 days. A file that cannot be removed is skipped. */
function pruneOldReplies(dir: string): void {
  const cutoff = Date.now() - REPLY_FILE_MAX_AGE_MS;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return; // best-effort cleanup
  }
  for (const name of names) {
    if (!/^reply-.*\.txt$/.test(name)) continue;
    const path = join(dir, name);
    try {
      if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
    } catch {
      // best-effort cleanup
    }
  }
}
