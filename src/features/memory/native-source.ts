// Reads the notes that Claude Code keeps in the auto memory directory of a project. Read only: nothing is written, and the
// directory comes from scripts/lib/native-memory-dir.mjs, so a switched-off memory, a directory the project names, a directory
// shared by every project, or a project name variable that names another folder gives no notes.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultMemoryDir, nativeMemoryDir } from '../../../scripts/lib/native-memory-dir.mjs';
import { logSwallowedError } from '../../lib/swallowed-error.js';
import { borrowsForeignGitDir } from './projects.js';

type Env = Record<string, string | undefined>;

/** Largest note read, in bytes. A larger file is left out without being read. */
const MAX_FILE_BYTES = 256 * 1024;

/** The index that Claude Code keeps in the memory directory; it is not a note. */
const INDEX_FILE = 'MEMORY.md';

export interface NativeMemoryEntry {
  /** The file name in the memory directory, for example "user_role.md". */
  id: string;
  /** The `name` of the frontmatter, else the file name without `.md`. */
  title: string;
  /** The text after the frontmatter, trimmed. */
  body: string;
  /** The modification date of the file, YYYY-MM-DD in UTC. */
  date: string;
  /** Claude Code writes these notes, so they come from the agent. */
  origin: 'agent';
}

/**
 * The notes of the auto memory directory of the project of `directory`, ordered by file name. Returns [] when the memory is
 * off, the project names its own directory, the directory is shared (a user setting names it for every project), the project
 * name variable names another folder, the directory does not exist, or its git storage is refused by borrowsForeignGitDir.
 * A file that cannot be read is logged and left out; the other files are still returned.
 */
export function readNativeMemoryEntries(directory: string, env?: Env): NativeMemoryEntry[] {
  const dir = ownMemoryDir(directory, env);
  if (dir === null || borrowsForeignGitDir(directory)) return [];
  return readNotesFolderEntries(dir);
}

/**
 * The notes of one memory folder, ordered by file name. The caller decides which folder it is: this reads the folder as it is named, with
 * the same file rules as readNativeMemoryEntries. A folder that does not exist has no notes; a file that cannot be read is logged and left out.
 */
export function readNotesFolderEntries(dir: string): NativeMemoryEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (!isMissing(error)) logSwallowedError('native memory directory', error);
    return [];
  }

  const entries: NativeMemoryEntry[] = [];
  for (const name of names.sort()) {
    try {
      const entry = entryOf(dir, name);
      if (entry !== null) entries.push(entry);
    } catch (error) {
      logSwallowedError(`native memory file ${name}`, error);
    }
  }
  return entries;
}

// The folder that Claude Code keeps for `directory` alone, or null when there is none, it is shared, or the project name variable
// names another folder. That folder belongs to the session that set the variable, and the folder without the variable is not the
// current folder of `directory`, so neither is read.
function ownMemoryDir(directory: string, env: Env | undefined): string | null {
  const current = env ?? process.env;
  const dir = nativeMemoryDir(directory, current);
  const plain = defaultMemoryDir(directory, { ...current, CLAUDE_CODE_PROJECT_DIR_NAME: undefined });
  return dir !== null && dir === plain ? dir : null;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

// The entry of one file of the memory directory, or null when the file is left out: hidden, not a Markdown note, the index,
// a link, a folder, a file too large, or a file with a second name (a hard link).
function entryOf(dir: string, name: string): NativeMemoryEntry | null {
  if (name.startsWith('.') || !name.endsWith('.md') || name === INDEX_FILE) return null;
  const path = join(dir, name);
  const stats = lstatSync(path);
  if (!stats.isFile() || stats.nlink > 1 || stats.size > MAX_FILE_BYTES) return null;
  return noteOf(name, readFileSync(path, 'utf8'), stats.mtimeMs);
}

function noteOf(name: string, text: string, mtimeMs: number): NativeMemoryEntry {
  const { header, body } = splitFrontmatter(text);
  return {
    id: name,
    title: nameOf(header) || name.slice(0, -'.md'.length),
    body: body.trim(),
    date: new Date(mtimeMs).toISOString().slice(0, 10),
    origin: 'agent',
  };
}

// The frontmatter lines and the text after them. Without a frontmatter the whole text is the body.
function splitFrontmatter(text: string): { header: string; body: string } {
  const match = /^\uFEFF?---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  return match ? { header: match[1] ?? '', body: match[2] } : { header: '', body: text };
}

// The `name` line of the frontmatter without its quotes, or '' when there is none.
function nameOf(header: string): string {
  const line = /^name:[ \t]*(.*?)[ \t\r]*$/m.exec(header);
  if (line === null) return '';
  const value = line[1];
  return /^(["']).*\1$/.test(value) ? value.slice(1, -1).trim() : value;
}
