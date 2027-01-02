// Shared helpers of the project-journey scripts: local day and time keys, ISO weeks, token estimates, one-line titles and the
// reading of the owner's sessions. Session rules come from the owner-goals prompt rules and the transcript reader.
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, resolve, sep } from 'node:path';
import { maskSecrets } from '../../../../scripts/lib/jev-mask.mjs';
import { listTranscripts, readTranscript } from '../../../../scripts/lib/transcript-reader.mjs';
import { findWorkspaceRoot, gitTopOf, repositoryIdentifierOfRoot, resolveOmcStateRoot, workspaceIdentifier } from '../../../../scripts/lib/state-root.mjs';
import { agentWrittenPrompts, isOwnerTyped, normalizeText, ownerTextOf, stripMemoryTags, unescapeJsonText } from '../../../owner-goals/scripts/lib/owner-prompts.mjs';
import { projectRootOf } from '../../../owner-goals/scripts/lib/store.mjs';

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

// One line of text, secrets masked: the form of every title in the journey files. Masking runs before the line breaks are joined, and again
// after the join: a value split over lines is recognized by its line ends before the join, and a command joined onto one line is masked as one.
export function oneLine(text) {
  return maskSecrets(maskSecrets(text).replace(/\s+/g, ' ').trim());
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

// The owner-typed prompts of a transcript (memory-tagged blocks stripped, empty ones dropped) and the agent text of its assistant records:
// the text blocks and the tool inputs, unescaped as the owner-goals export reads them, joined per record so a fingerprint across blocks is found.
function transcriptParts(entries) {
  const typed = [];
  const records = new Map();
  for (const entry of entries) {
    const epoch = Date.parse(entry.ts);
    if (!Number.isFinite(epoch)) continue;
    if (isOwnerTyped(entry)) {
      const text = ownerTextOf(stripMemoryTags(entry.text ?? '')) ?? '';
      if (text !== '') typed.push({ epoch, text });
    } else if (entry.role === 'assistant' && (entry.kind === 'text' || entry.kind === 'tool_use')) {
      const piece = entry.kind === 'text' ? entry.text ?? '' : unescapeJsonText(entry.inputJson ?? '');
      const record = records.get(entry.ts) ?? { epoch, parts: [] };
      record.parts.push(piece);
      records.set(entry.ts, record);
    }
  }
  const chunks = [...records.values()].map((record) => ({ epoch: record.epoch, text: normalizeText(record.parts.join(' ')) }));
  return { typed, chunks };
}

// The sessions of every Claude transcript modified since `since` (epoch ms), oldest first. A session has its root (the project root of
// its working directory, or the directory itself outside git, or '' without a working directory), its owner prompts (the prompts the
// owner typed), the last assistant text of the main thread and its usage rows. With `root`, only the transcripts of that project are
// parsed. A transcript whose working directory lies in no git repository (a removed worktree whose folder sat outside one, for example)
// cannot be placed in a project: it is counted in `stats.unplaced_transcripts`, and it is parsed only without `root`. `stats.transcripts_read` counts the
// transcripts parsed. Subagent transcripts (`agent-*.jsonl` under `subagents/`, at any depth) have no owner prompts; their usage rows are sidechain rows. An owner prompt
// that an agent wrote first is left out by the text of the agent in every transcript read, the subagents' included.
export async function readSessions({ since = 0, root = null, includeSubagents = false, stats = {} } = {}) {
  const rootOf = createRootOf();
  const parsed = [];
  const agentChunks = [];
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
    const { entries } = await readTranscript(file, { dedupeUserPrompts: true, withInput: true });
    const parts = transcriptParts(entries);
    agentChunks.push(...parts.chunks);
    const texts = entries.filter((entry) => entry.kind === 'text' && !entry.isSidechain && Number.isFinite(Date.parse(entry.ts)));
    const last = texts.length > 0 ? texts[texts.length - 1] : null;
    const usage = entries
      .filter((entry) => entry.usage && Number.isFinite(Date.parse(entry.ts)))
      .map((entry) => ({ ms: Date.parse(entry.ts), messageId: entry.messageId, isSidechain: entry.isSidechain || subagent, usage: entry.usage }));
    parsed.push({
      file,
      cwd,
      root: sessionRoot,
      unplaced,
      typed: subagent ? [] : parts.typed,
      lastText: last ? { ms: Date.parse(last.ts), text: stripMemoryTags(last.text ?? '') } : null,
      usage,
    });
  }
  // The agent text of all the transcripts is known only now, so the owner's prompts are checked after the loop, not per transcript.
  const written = agentWrittenPrompts(parsed.flatMap((session) => session.typed), agentChunks);
  const sessions = parsed.map(({ typed, ...session }) => ({
    ...session,
    prompts: typed
      .filter((prompt) => !written.has(prompt))
      .map((prompt) => ({ ms: prompt.epoch, text: prompt.text }))
      .sort((a, b) => a.ms - b.ms),
  }));
  return sessions.sort((a, b) => (a.prompts[0]?.ms ?? Infinity) - (b.prompts[0]?.ms ?? Infinity));
}

// The state directories of a project and its workspace register, as `{ dirs, register }` (`register` is null without a register).
// The project's own directory is `<omc root>/<project id>/state`, for the id the decision trail writer uses (`getProjectIdentifier` with
// OMC_DISABLE_MULTIREPO=1); the legacy `<omc root>/state` holds no project identity. A marker makes the omc root shared by sibling projects when
// it is not the repository's own `.omc` (a marker in a parent folder): then only the project's own directory is read. Without a marker, the repository's own `.omc` is read in full (`<omc root>/state` and every `<omc root>/*/state`), so a change of the origin
// keeps the history written under the earlier id. With a marker in the repository's root, the verification ledger is written under the
// workspace id in that same `.omc`, next to the trails of any repository nested under the root. So the directories read are those named after
// this repository (the name stays when the origin changes), and the workspace directory is returned as `register`, read through `ownLedgerRows`.
// The legacy `<omc root>/state` is read there too: no other repository writes it, so it is this repository's history from before the marker.
export async function stateDirsOf(root) {
  const omcRoot = await resolveOmcStateRoot(root);
  const id = repositoryIdentifierOfRoot(gitTopOf(root) ?? resolve(root));
  const own = join(omcRoot, id, 'state');
  const ownRoot = omcRoot === join(root, '.omc');
  const workspace = findWorkspaceRoot(root);
  if (workspace !== null && !ownRoot) return { dirs: [own], register: null };
  if (workspace !== null) {
    const name = id.replace(/-[0-9a-f]{16}$/, '');
    const registerId = workspaceIdentifier(workspace);
    const dirs = subdirsOf(omcRoot).filter((dir) => dir !== registerId && dir.startsWith(`${name}-`) && /^[0-9a-f]{16}$/.test(dir.slice(name.length + 1)));
    return { dirs: [join(omcRoot, 'state'), ...dirs.map((dir) => join(omcRoot, dir, 'state'))], register: join(omcRoot, registerId, 'state') };
  }
  if (ownRoot) return { dirs: [join(omcRoot, 'state'), ...subdirsOf(omcRoot).map((dir) => join(omcRoot, dir, 'state'))], register: null };
  return { dirs: [join(omcRoot, 'state'), own], register: null };
}

// The names of the directories in `dir`, sorted; a missing directory has none.
function subdirsOf(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

// The rows of a verification ledger (header first) whose sha is a commit of the repository at `root`. The workspace register has no project
// identity, and the rows of the repositories that share it name commits this repository does not have. A row without a sha is left out too,
// since nothing ties it to this repository.
export function ownLedgerRows(root, file) {
  const [header = [], ...rows] = tsvRows(file);
  const shaOf = (row) => (row[header.indexOf('sha')] ?? '').trim();
  const commits = commitsOf(root, [...new Set(rows.map(shaOf).filter((sha) => /^[0-9a-f]{7,64}$/i.test(sha)))]);
  return [header, ...rows.filter((row) => commits.has(shaOf(row)))];
}

// The shas of `shas` that name a commit of the repository at `root`: one `git cat-file --batch-check` answers all of them, one line each, in order.
function commitsOf(root, shas) {
  if (shas.length === 0) return new Set();
  const result = spawnSync('git', ['-C', root, 'cat-file', '--batch-check'], { input: shas.map((sha) => `${sha}^{commit}\n`).join(''), encoding: 'utf-8', maxBuffer: GIT_OUTPUT_BYTES });
  if (result.error) throw new Error(`git cat-file: ${result.error.message}`);
  if (result.status !== 0) throw new Error((result.stderr || 'git cat-file failed').trim());
  const lines = result.stdout.split('\n');
  return new Set(shas.filter((_, index) => /^[0-9a-f]+ commit \d+$/.test(lines[index] ?? '')));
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
