/**
 * `omc refs [number] [--all] [--json]`: who works on an issue or pull request number. Lists the live sessions and the
 * teleported worktrees that the work-refs records hold for it, then the pull requests bound by hand. Work comes before
 * mentions. Reads only; it writes nothing.
 */
import { readClaudeAgents } from '../../../scripts/lib/jev-pool.mjs';
import { findWorkRefs, repoName, type WorkIntent, type WorkRefSource } from '../../../scripts/lib/work-refs.mjs';
import { listPullRequestBindings, SESSION_PR_SWITCH } from '../../features/session-pr/store.js';
import { terminalText } from '../../lib/terminal-text.js';
import { resolveToWorktreeRoot } from '../../lib/worktree-paths.js';

export interface RefsOptions {
  /** Every repository, not only the one of the working directory. */
  all?: boolean;
  json?: boolean;
  /** The directory whose repository is listed. Defaults to the working directory. */
  cwd?: string;
}

/** One line of `omc refs`: a session or a teleported worktree that holds the number, or a pull request bound by hand. */
export interface RefLine {
  number: number;
  /** The repository key: its lower-case name, or the full path of a project without origin. */
  repo: string;
  intent: WorkIntent;
  /** `live` and `no session` come from work-refs records; `bound` from a binding made by hand. */
  state: 'live' | 'no session' | 'bound';
  sessionId: string | null;
  /** The name `claude agents --json` gives the session; null when that read gives none. */
  sessionName: string | null;
  cwd: string | null;
  at: string;
  source: WorkRefSource | 'binding';
}

const LABEL: Record<WorkRefSource | 'binding', string> = {
  prompt: 'from the prompt',
  branch: 'from the branch',
  teleport: 'from teleport',
  binding: 'bound by hand',
};

/** `123` or `#123` as a number, or null when the text is neither. */
function parseNumber(reference: string): number | null {
  const match = /^#?(\d+)$/.exec(reference.trim());
  if (match === null) return null;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** A repository key that is a directory path, not a name: a project without origin. Names hold no separator. */
function isPathKey(key: string): boolean {
  return /[\\/]/.test(key);
}

/** The last part of a repository key: of a path, or of `host/owner/repo`. */
function lastPart(key: string): string {
  return key.split(/[\\/]/).filter((part) => part !== '').pop() ?? key;
}

/** The names of the sessions in `ids`, read from `claude agents --json`. A read that fails gives no names. */
function sessionNames(ids: ReadonlySet<string>): Map<string, string> {
  const names = new Map<string, string>();
  if (ids.size === 0) return names;
  const read = readClaudeAgents({ env: process.env, timeoutMs: 1500 });
  if ('error' in read) return names;
  for (const row of read.agents) {
    if (row === null || typeof row !== 'object') continue;
    const { sessionId, name } = row as { sessionId?: unknown; name?: unknown };
    if (typeof sessionId === 'string' && ids.has(sessionId) && typeof name === 'string' && name.trim() !== '') {
      names.set(sessionId, name.trim());
    }
  }
  return names;
}

/** The lines for `number` (any when undefined) in `repo` (any when undefined): work first, then mentions, newest first. */
function collectLines(directory: string, number: number | undefined, repo: string | undefined): RefLine[] {
  // Compared as stored: findWorkRefs lower-cases its repository filter, which would miss a path with capitals.
  const found: RefLine[] = findWorkRefs({ number })
    .filter((ref) => repo === undefined || ref.repo === repo)
    .map((ref): RefLine => ({
      number: ref.number,
      repo: ref.repo,
      intent: ref.intent,
      state: ref.sessionId === null ? 'no session' : 'live',
      sessionId: ref.sessionId,
      sessionName: null,
      cwd: ref.cwd,
      at: ref.at,
      source: ref.source,
    }));
  // Bindings by hand are read only while their switch is on, as `omc pr list` requires. A binding names its GitHub repository, which
  // cannot match a project without origin; a project keyed by its path keeps all its bindings, as its state holds only its own.
  const bound: RefLine[] = process.env[SESSION_PR_SWITCH] === '1'
    ? listPullRequestBindings({ directory, prNumber: number })
      .map(({ sessionId, binding }): RefLine => ({
        number: binding.number,
        repo: lastPart(binding.repository),
        intent: 'work',
        state: 'bound',
        sessionId,
        sessionName: null,
        cwd: null,
        at: binding.boundAt,
        source: 'binding',
      }))
      .filter((line) => repo === undefined || isPathKey(repo) || line.repo === repo)
    : [];

  const lines = [...found, ...bound];
  lines.sort((a, b) => (a.intent === b.intent ? 0 : a.intent === 'work' ? -1 : 1)
    || (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  const names = sessionNames(new Set(lines.flatMap((line) => (line.sessionId === null ? [] : [line.sessionId]))));
  for (const line of lines) {
    if (line.sessionId !== null) line.sessionName = names.get(line.sessionId) ?? null;
  }
  return lines;
}

/** Local HH:MM of an ISO time. */
function clock(at: string): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** One text line of a ref: the state, then the session or folder, then the time when live, then the source. Escaped for the terminal. */
function lineText(line: RefLine): string {
  const label = line.intent === 'mention' ? 'only mentioned' : LABEL[line.source];
  const who = line.sessionName ?? line.sessionId ?? '-';
  let rest: string[];
  if (line.state === 'bound') rest = [who, `(${label})`];
  else if (line.state === 'live') rest = [who, line.cwd ?? '-', `since ${clock(line.at)}`, `(${label})`];
  else rest = [line.cwd ?? '-', `(${label})`];
  return terminalText(`  ${line.state.padEnd(10)}  ${rest.join('  ')}`);
}

/**
 * The header name of each repository key: its last part, or the whole key when another key has the same last part (two projects
 * of one name). A key is shown in full only then.
 */
function headerNames(keys: readonly string[]): Map<string, string> {
  const count = new Map<string, number>();
  for (const key of keys) count.set(lastPart(key), (count.get(lastPart(key)) ?? 0) + 1);
  return new Map(keys.map((key): [string, string] => [key, count.get(lastPart(key)) === 1 ? lastPart(key) : key]));
}

/** The text of the lines, grouped under a `#number  repo` header per number and repository, in first-seen order. */
function renderText(lines: RefLine[]): string[] {
  const names = headerNames([...new Set(lines.map((line) => line.repo))]);
  const groups = new Map<string, RefLine[]>();
  for (const line of lines) {
    const key = `#${line.number}  ${names.get(line.repo) ?? line.repo}`;
    groups.set(key, [...(groups.get(key) ?? []), line]);
  }
  const out: string[] = [];
  for (const [header, group] of groups) {
    out.push(terminalText(header));
    for (const line of group) out.push(lineText(line));
  }
  return out;
}

/** `omc refs [number] [--all] [--json]`. Exit code 0 on a result and on no result; 1 on a bad number. */
export function refsCommand(reference: string | undefined, options: RefsOptions = {}): number {
  try {
    let number: number | undefined;
    if (reference !== undefined) {
      const parsed = parseNumber(reference);
      if (parsed === null) {
        console.error(`Error: ${reference} is not an issue or pull request number.`);
        return 1;
      }
      number = parsed;
    }
    const directory = options.cwd ?? resolveToWorktreeRoot(process.cwd());
    const repo = options.all ? undefined : repoName(directory);
    const lines = collectLines(directory, number, repo);
    if (options.json) {
      console.log(JSON.stringify(lines, null, 2));
      return 0;
    }
    if (lines.length === 0) {
      console.log(number === undefined
        ? `Nobody is working on any number in ${terminalText(repo === undefined ? 'any repository' : lastPart(repo))}.`
        : `Nobody is working on #${number}.`);
      return 0;
    }
    for (const text of renderText(lines)) console.log(text);
    return 0;
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
