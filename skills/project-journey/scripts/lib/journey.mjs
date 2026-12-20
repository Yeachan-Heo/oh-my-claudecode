// Shared helpers of the project-journey scripts: local day and time keys, ISO weeks, token estimates, one-line titles and the
// reading of the owner's sessions. Session rules come from the owner-goals prompt rules and the transcript reader.
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, sep } from 'node:path';
import { maskSecrets } from '../../../../scripts/lib/jev-mask.mjs';
import { listTranscripts, readTranscript } from '../../../../scripts/lib/transcript-reader.mjs';
import { isOwnerTyped } from '../../../owner-goals/scripts/lib/owner-prompts.mjs';
import { projectRootOf } from '../../../owner-goals/scripts/request-ledger.mjs';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (value) => String(value).padStart(2, '0');

// Local calendar day of an epoch, as YYYY-MM-DD.
export function localDay(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Local clock time of an epoch, as HH:MM.
export function localTime(ms) {
  const date = new Date(ms);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// `Mon DD, YYYY` for a YYYY-MM-DD key; English month names whatever the locale.
export function dayHeading(day) {
  const [year, month, date] = day.split('-').map(Number);
  return `${MONTHS[month - 1]} ${pad(date)}, ${year}`;
}

// ISO week of a YYYY-MM-DD key: the week-year, the week number and the Monday and Sunday of the week as keys.
export function isoWeekOf(day) {
  const [year, month, date] = day.split('-').map(Number);
  const utc = new Date(Date.UTC(year, month - 1, date));
  const weekday = (utc.getUTCDay() + 6) % 7;
  const monday = new Date(utc.getTime() - weekday * 86_400_000);
  const thursday = new Date(monday.getTime() + 3 * 86_400_000);
  const weekYear = thursday.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(weekYear, 0, 4));
  const firstWeekday = (firstThursday.getUTCDay() + 6) % 7;
  const firstMonday = new Date(firstThursday.getTime() - firstWeekday * 86_400_000);
  const week = Math.round((monday.getTime() - firstMonday.getTime()) / (7 * 86_400_000)) + 1;
  const sunday = new Date(monday.getTime() + 6 * 86_400_000);
  const key = (value) => value.toISOString().slice(0, 10);
  return { year: weekYear, week, monday: key(monday), sunday: key(sunday) };
}

// Estimated tokens of a text: one token per four bytes, rounded up.
export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

// One line of text, secrets masked: the form of every title in the journey files.
export function oneLine(text) {
  return maskSecrets(text.replace(/\s+/g, ' ').trim());
}

// Project root of a working directory (the main checkout for a worktree), or null outside git. Results are memoized per directory.
export function createRootOf() {
  const memo = new Map();
  return (cwd) => {
    if (!cwd) return null;
    if (!memo.has(cwd)) memo.set(cwd, projectRootOf(cwd));
    return memo.get(cwd);
  };
}

// The first working directory written in a transcript, read line by line up to the first record that has one; null when there is none.
// The rest of the file is not parsed, so a transcript of another project costs one short read.
export async function firstCwd(file) {
  const input = createReadStream(file, { encoding: 'utf-8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"cwd"')) continue;
      try {
        const { cwd } = JSON.parse(line);
        if (typeof cwd === 'string' && cwd !== '') return cwd;
      } catch {
        // Not a record: the line is skipped, as the transcript reader skips it.
      }
    }
    return null;
  } finally {
    lines.close();
    input.destroy();
  }
}

// The sessions of every Claude transcript modified since `since` (epoch ms), oldest first. A session has its root (the project root of
// its working directory, or the directory itself outside git, or '' without a working directory), its owner prompts (the prompts the
// owner typed), the last assistant text of the main thread and its usage rows. With `root`, only the transcripts of that project are
// parsed. A transcript whose working directory is no longer a git checkout (a removed worktree, for example) cannot be placed in a
// project: it is counted in `stats.unplaced_transcripts`, and it is parsed only without `root`. `stats.transcripts_read` counts the
// transcripts parsed. Subagent transcripts (`subagents/*.jsonl`) have no owner prompts; their usage rows are sidechain rows.
export async function readSessions({ since = 0, root = null, includeSubagents = false, stats = {} } = {}) {
  const rootOf = createRootOf();
  const sessions = [];
  stats.transcripts_read = 0;
  stats.unplaced_transcripts = 0;
  for (const { file } of await listTranscripts({ since, codexDir: null, includeSubagents })) {
    const cwd = await firstCwd(file);
    const resolved = rootOf(cwd);
    const unplaced = cwd !== null && resolved === null;
    if (unplaced) stats.unplaced_transcripts += 1;
    const sessionRoot = resolved ?? cwd ?? '';
    if (root !== null && (unplaced || sessionRoot !== root)) continue;
    stats.transcripts_read += 1;
    const subagent = file.includes(`${sep}subagents${sep}`);
    const { entries } = await readTranscript(file, { dedupeUserPrompts: true });
    const prompts = subagent ? [] : entries
      .filter((entry) => isOwnerTyped(entry))
      .map((entry) => ({ ms: Date.parse(entry.ts), text: entry.text ?? '' }))
      .filter((prompt) => Number.isFinite(prompt.ms))
      .sort((a, b) => a.ms - b.ms);
    const texts = entries.filter((entry) => entry.kind === 'text' && !entry.isSidechain && Number.isFinite(Date.parse(entry.ts)));
    const last = texts.length > 0 ? texts[texts.length - 1] : null;
    const usage = entries
      .filter((entry) => entry.usage && Number.isFinite(Date.parse(entry.ts)))
      .map((entry) => ({ ms: Date.parse(entry.ts), messageId: entry.messageId, isSidechain: entry.isSidechain || subagent, usage: entry.usage }));
    sessions.push({
      file,
      cwd,
      root: sessionRoot,
      unplaced,
      prompts,
      lastText: last ? { ms: Date.parse(last.ts), text: last.text ?? '' } : null,
      usage,
    });
  }
  return sessions.sort((a, b) => (a.prompts[0]?.ms ?? Infinity) - (b.prompts[0]?.ms ?? Infinity));
}

// Cells of each non-empty line of a tab-separated file; a missing file has no rows.
export function tsvRows(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8').split('\n').filter((line) => line.trim() !== '').map((line) => line.split('\t'));
}

// Paths of the files of `dir` whose names match `pattern`, sorted; a missing directory has none.
export function tsvFilesIn(dir, pattern) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => pattern.test(name)).sort().map((name) => join(dir, name));
}

// Runs git with the arguments in `cwd`, returning the stdout lines; a failing command throws with its message.
// Output of a long history (about 60 bytes a commit) must fit, so the buffer is large; an overflow is reported as itself.
const GIT_OUTPUT_BYTES = 256 * 1024 * 1024;
export function gitLines(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf-8', maxBuffer: GIT_OUTPUT_BYTES });
  if (result.error) throw new Error(`git ${args[0]}: ${result.error.message}`);
  if (result.status !== 0) throw new Error((result.stderr || `git ${args[0]} failed`).trim());
  return result.stdout.split('\n').filter((line) => line !== '');
}
