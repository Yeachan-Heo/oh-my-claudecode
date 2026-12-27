/**
 * `omc compress stats` - the bytes saved by the tool-result compression, read from the savings log that the PostToolUse hook writes
 * under OMC_COMPRESS_OUTPUT. `omc compress simulate <file>` - what the cut would save on a file; it writes nothing.
 *
 * `omc compress rules validate`, `rules explain <command>` and `trust` - the rules file of the tool-result compression
 * (scripts/lib/compress-rules.mjs): `rules validate` checks the user file and the project file (exit 1 on the first error),
 * `rules explain` prints the rule that a Bash command matches, as the hook applies it, and `trust` stores the sha256 of the
 * project file, so its rules apply.
 *
 * A percentage is the byte ratio of the tool results. Tokens are bytes / 4 and approximate; the saving on the bill is smaller.
 */

import { Buffer } from 'node:buffer';
import { existsSync } from 'node:fs';
import { createInterface } from 'readline/promises';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot, resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import { readSavingsRows, savingsLogPath, type SavingsRow } from '../../../scripts/lib/compress-savings-log.mjs';
import {
  applyChain,
  findCompressRule,
  hashText,
  loadCompressRules,
  parseRulesText,
  readRulesFile,
  ruleFilePaths,
  trustRuleFile,
  type RuleFilePaths,
  type RuleTest,
} from '../../../scripts/lib/compress-rules.mjs';
import { readRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { compressToolOutput } from '../../../scripts/lib/tool-output-compress.mjs';
import {
  COMPRESS_MIN_INPUT_BYTES,
  COMPRESS_MIN_SAVED_BYTES,
  COMPRESS_MIN_SAVED_RATIO,
} from '../../../scripts/lib/tool-output-cut.mjs';
import { rtkRules } from '../../../scripts/lib/command-filters/rtk-rules.mjs';
import { filterFor } from '../../../scripts/lib/command-filters/index.mjs';
import { claudeProjectDir, groupUncutCalls, listBashCalls, transcriptFilesOf } from '../../../scripts/lib/bash-history.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
/** The savings log keeps 30 days of rows, so a window cannot reach further back. */
const MAX_WINDOW_DAYS = 30;
const DEFAULT_SINCE = '7d';
const DEFAULT_TOOL = 'Bash';
const GROUP_FIELDS = ['tool', 'kind', 'rule', 'agent', 'day', 'week', 'month'] as const;
type GroupField = (typeof GROUP_FIELDS)[number];
const NOTE = 'Percentages are the byte ratio of the tool results. Tokens are bytes / 4, approximate; the saving on the bill is smaller.';

export interface CompressStatsOptions {
  since?: string;
  by?: string;
  json?: boolean;
  csv?: boolean;
}

export interface CompressSimulateOptions {
  tool?: string;
  json?: boolean;
}

interface Totals {
  rows: number;
  before: number;
  after: number;
  saved: number;
  pct: number;
  shadow: number;
  shadowBefore: number;
  shadowAfter: number;
  shadowSaved: number;
  shadowPct: number;
}

interface GroupTotals extends Totals {
  key: string;
}

function isGroupField(value: string): value is GroupField {
  return (GROUP_FIELDS as readonly string[]).includes(value);
}

/** The start of a window in epoch milliseconds: `today` is local midnight, `<N>d` is N days before `now`. */
export function windowStart(since: string, now: number): number {
  if (since === 'today') {
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    return midnight.getTime();
  }
  const match = /^(\d+)d$/.exec(since);
  const days = match ? Number(match[1]) : Number.NaN;
  if (!(days >= 1 && days <= MAX_WINDOW_DAYS)) {
    throw new Error(`--since takes "today" or a number of days from 1d to ${MAX_WINDOW_DAYS}d, got "${since}"`);
  }
  return now - days * DAY_MS;
}

function percent(saved: number, before: number): number {
  return before === 0 ? 0 : Math.round((saved / before) * 1000) / 10;
}

const tokens = (bytes: number): number => Math.round(bytes / 4);

// A shadow row is a result that was not replaced (OMC_COMPRESS_OUTPUT=shadow): it is counted apart and not as saved.
function totalsOf(rows: SavingsRow[]): Totals {
  let before = 0;
  let after = 0;
  let applied = 0;
  let shadow = 0;
  let shadowBefore = 0;
  let shadowAfter = 0;
  for (const row of rows) {
    if (row.shadow) {
      shadow++;
      shadowBefore += row.before;
      shadowAfter += row.after;
      continue;
    }
    applied++;
    before += row.before;
    after += row.after;
  }
  const saved = before - after;
  const shadowSaved = shadowBefore - shadowAfter;
  return {
    rows: applied,
    before,
    after,
    saved,
    pct: percent(saved, before),
    shadow,
    shadowBefore,
    shadowAfter,
    shadowSaved,
    shadowPct: percent(shadowSaved, shadowBefore),
  };
}

const pad2 = (value: number): string => String(value).padStart(2, '0');

// The local day of a row (YYYY-MM-DD), its month (YYYY-MM) or the Monday of its week (YYYY-MM-DD).
function timeKeyOf(ts: string, field: 'day' | 'week' | 'month'): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '(none)';
  const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (field === 'day') return day;
  if (field === 'month') return day.slice(0, 7);
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - ((date.getDay() + 6) % 7));
  return `${monday.getFullYear()}-${pad2(monday.getMonth() + 1)}-${pad2(monday.getDate())}`;
}

function groupKeyOf(row: SavingsRow, field: GroupField): string {
  if (field === 'day' || field === 'week' || field === 'month') return timeKeyOf(row.ts, field);
  const value = row[field];
  return value ? String(value) : '(none)';
}

function groupsOf(rows: SavingsRow[], field: GroupField): GroupTotals[] {
  const byKey = new Map<string, SavingsRow[]>();
  for (const row of rows) {
    const key = groupKeyOf(row, field);
    const members = byKey.get(key);
    if (members) members.push(row);
    else byKey.set(key, [row]);
  }
  return [...byKey]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, members]) => ({ key, ...totalsOf(members) }));
}

// One CSV line: a cell with a comma, a quote or a line break is quoted, and its quotes doubled.
const csvLine = (cells: Array<string | number>): string =>
  cells.map((cell) => {
    const text = String(cell);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(',');

const totalsLine = (t: Totals): string =>
  `before ${t.before} B, after ${t.after} B, saved ${t.saved} B (${t.pct.toFixed(1)}%)`;

/** `omc compress stats`: prints the savings of the window, optionally grouped. Exit code 1 for a bad option or an unreadable log. */
export function compressStatsCommand(
  options: CompressStatsOptions,
  directory: string = process.cwd(),
  now: number = Date.now(),
): number {
  const since = options.since ?? DEFAULT_SINCE;
  const by = options.by;
  if (by !== undefined && !isGroupField(by)) {
    console.error(`omc compress stats: --by takes one of ${GROUP_FIELDS.join(', ')}, got "${by}"`);
    return 1;
  }
  let rows: SavingsRow[];
  try {
    rows = readSavingsRows(savingsLogPath(getOmcRoot(resolveSessionStateAnchor(directory))), windowStart(since, now));
  } catch (error) {
    console.error(`omc compress stats: ${(error as Error).message}`);
    return 1;
  }
  const total = totalsOf(rows);
  const groups = by === undefined ? undefined : groupsOf(rows, by);

  if (options.json) {
    console.log(JSON.stringify({ since, ...total, ...(by === undefined ? {} : { by, groups }) }, null, 2));
    return 0;
  }
  if (options.csv) {
    const lines = by === undefined
      ? [csvLine(['before', 'after', 'saved', 'pct']), csvLine([total.before, total.after, total.saved, total.pct])]
      : [csvLine([by, 'before', 'after', 'saved', 'pct']), ...(groups ?? []).map((group) => csvLine([group.key, group.before, group.after, group.saved, group.pct]))];
    console.log(lines.join('\n'));
    return 0;
  }
  const lines = [
    `Tool-result compression, since ${since}: ${total.rows} calls`,
    totalsLine(total),
    `tokens, approximate (bytes / 4): before ${tokens(total.before)}, after ${tokens(total.after)}, saved ${tokens(total.saved)}`,
  ];
  if (total.shadow > 0) {
    lines.push(
      `shadow calls (not replaced, left out of the totals): ${total.shadow}, which would save ${total.shadowSaved} B ` +
        `(${total.shadowPct.toFixed(1)}%)`,
    );
  }
  if (groups !== undefined) {
    lines.push(`by ${by}:`);
    for (const group of groups) {
      const shadowNote = group.shadow > 0 ? `; shadow ${group.shadow} calls would save ${group.shadowSaved} B` : '';
      lines.push(`  ${group.key}: ${group.rows} calls, ${totalsLine(group)}${shadowNote}`);
    }
  }
  lines.push(NOTE);
  console.log(lines.join('\n'));
  return 0;
}

/**
 * `omc compress simulate <file>`: runs the cut on the file as a result of `--tool` (Bash by default) and prints the kind and the
 * sizes. The cut runs as a dry run, as in shadow mode: a JSON cut can name its original, and nothing is written. Exit code 1 when
 * the file cannot be read.
 */
export function compressSimulateCommand(file: string, options: CompressSimulateOptions): number {
  const tool = options.tool ?? DEFAULT_TOOL;
  let before: number;
  let cut: ReturnType<typeof compressToolOutput>;
  try {
    const text = readRegularFile(file);
    before = Buffer.byteLength(text, 'utf8');
    cut = compressToolOutput({ toolName: tool, text, store: { stateRoot: getOmcRoot(), session: 'simulate', dryRun: true } });
  } catch (error) {
    console.error(`omc compress simulate: cannot cut ${file}: ${(error as Error).message}`);
    return 1;
  }
  const kind = cut?.kind ?? 'none';
  const saved = cut?.savedBytes ?? 0;
  const after = before - saved;
  const pct = percent(saved, before);

  if (options.json) {
    console.log(JSON.stringify({ tool, kind, before, after, saved, pct }, null, 2));
    return 0;
  }
  const lines = [
    `kind=${kind} tool=${tool}`,
    `before=${before} B after=${after} B saved=${saved} B (${pct.toFixed(1)}%)`,
    `tokens, approximate (bytes / 4): before ${tokens(before)}, after ${tokens(after)}, saved ${tokens(saved)}`,
  ];
  if (kind === 'none') {
    lines.push(
      `not cut: a Read, Edit, Write or NotebookEdit result is never cut; a text under ${COMPRESS_MIN_INPUT_BYTES} B, or a cut that saves ` +
        `under ${COMPRESS_MIN_SAVED_BYTES} B and ${COMPRESS_MIN_SAVED_RATIO * 100}%, is left as it is`,
    );
  }
  if (tool === DEFAULT_TOOL) lines.push('command filters (git, cargo, go test, ...) are not simulated: only the generic cut is shown');
  lines.push('nothing was written: this is a dry run', NOTE);
  console.log(lines.join('\n'));
  return 0;
}

export interface CompressCommandOptions {
  /** The project directory; the working directory when omitted. */
  cwd?: string;
}

// The rules file of a call is the one the hook reads (scripts/lib/state-root.mjs resolveDistStateRoot): the git toplevel of the
// directory under OMC_STATE_DIR, else its worktree root, which is the superproject of a submodule. A call from a subdirectory
// finds the file of the root.
function pathsFor(options: CompressCommandOptions, home?: string): RuleFilePaths {
  const cwd = options.cwd ?? process.cwd();
  const root = process.env.OMC_STATE_DIR ? getGitTopLevel(cwd) : getWorktreeRoot(cwd);
  return ruleFilePaths({ stateRoot: getOmcRoot(root ?? cwd), home });
}

/** `omc compress rules validate`: checks each rules file that exists. Returns 1 when one does not check. */
export function compressRulesValidateCommand(options: CompressCommandOptions = {}): number {
  const paths = pathsFor(options);
  const files: Array<[string | null, 'user' | 'project']> = [[paths.user, 'user'], [paths.project, 'project']];
  let present = 0;
  let failed = false;
  for (const [file, source] of files) {
    if (file === null || !existsSync(file)) continue;
    present++;
    try {
      console.log(`${file}: ${readRulesFile(file, source).length} rule(s) valid`);
    } catch (error) {
      console.error(`[omc compress] ${error instanceof Error ? error.message : String(error)}`);
      failed = true;
    }
  }
  if (present === 0) console.log('[omc compress] no rules file: none of the user or project file exists');
  return failed ? 1 : 0;
}

/** `omc compress rules explain <command>`: prints the rule that a Bash command matches. Returns 0; a missing match is not an error. */
export function compressRulesExplainCommand(command: string, options: CompressCommandOptions = {}): number {
  const { rules, notices } = loadCompressRules(pathsFor(options));
  for (const notice of notices) console.log(notice);
  const rule = findCompressRule(rules, { tool: 'Bash', command });
  if (!rule) {
    console.log(`no rule matches "${command}"; the command filters and the generic compressor apply`);
    return 0;
  }
  const action = rule.passthrough ? 'passthrough (result unchanged)' : `chain ${rule.chain.map((item) => item.label).join(', ')}`;
  console.log(`${rule.id} (${rule.file}): ${action}`);
  return 0;
}

export interface CompressTrustOptions extends CompressCommandOptions {
  /** Whether the command runs in a terminal (stdin and stdout). The default checks it; tests set it. */
  interactive?: boolean;
  /** Reads the answer to the question. The default reads one line from the terminal with readline/promises; tests set it. */
  answer?: () => string | Promise<string>;
}

// Reads one line from the terminal through readline/promises, as `omc ssh add --trust-host` reads its confirmation. A closed
// input answers with an empty line, so the command does not wait for a line that cannot come.
async function readTerminalLine(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const closed = new Promise<string>((resolveClosed) => {
      rl.once('close', () => resolveClosed(''));
    });
    return await Promise.race([rl.question(''), closed]);
  } finally {
    rl.close();
  }
}

/**
 * `omc compress trust`: shows the rules of the project rules file and trusts the file as it is now, after a yes typed in an
 * interactive terminal. Returns 1 when the file is missing or does not check, when there is no terminal, or when the answer is not yes.
 */
export async function compressTrustCommand(options: CompressTrustOptions = {}): Promise<number> {
  const paths = pathsFor(options);
  const project = paths.project;
  if (project === null || !existsSync(project)) {
    console.error(`[omc compress] no project rules file at ${project ?? '(no state root)'}`);
    return 1;
  }
  const interactive = options.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  if (!interactive) {
    console.error('[omc compress] trust needs an interactive terminal: run omc compress trust in one, read the rules it shows, then type yes');
    return 1;
  }
  try {
    const text = readRegularFile(project);
    parseRulesText(text, { source: 'project', file: project });
    const sha256 = hashText(text);
    console.log(`Project rules file ${project} (sha256 ${sha256}):`);
    // JSON.stringify escapes control characters, so a rule cannot hide text from the reader with terminal escapes.
    for (const rule of JSON.parse(text).rules) console.log(`  ${JSON.stringify(rule)}`);
    console.log('These rules change the tool results the model reads in this project. Type yes to trust them:');
    const answer = await (options.answer ?? readTerminalLine)();
    if (answer.trim() !== 'yes') {
      console.error('[omc compress] not trusted: the answer was not yes');
      return 1;
    }
    trustRuleFile(project, paths.trust, new Date(), sha256);
    console.log(`trusted ${project} (sha256 ${sha256})`);
    return 0;
  } catch (error) {
    console.error(`[omc compress] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

export interface CompressRulesTestOptions extends CompressCommandOptions {
  /** Runs the tests of this rule only. */
  rule?: string;
}

/**
 * `omc compress rules test [--rule <id>]`: runs the tests of the built-in rules (ported from rtk), the user rules and the
 * trusted project rules. Each failing test prints its rule id, its name and both texts. Returns 1 when a test fails or the
 * named rule does not exist, or a rules file does not load; 0 otherwise.
 */
export function compressRulesTestCommand(options: CompressRulesTestOptions = {}): number {
  let builtIn: ReturnType<typeof rtkRules>;
  try {
    builtIn = rtkRules();
  } catch (error) {
    console.error(`[omc compress] built-in rules not loaded: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const suites: Array<{ id: string; tests: RuleTest[]; run: (input: string) => string }> = builtIn.map((rule) => ({
    id: rule.id,
    tests: rule.tests,
    run: (input: string) => applyChain(rule.chain, input),
  }));
  const { rules, notices, failures } = loadCompressRules(pathsFor(options));
  for (const notice of notices) console.log(notice);
  for (const rule of rules) {
    suites.push({
      id: rule.id,
      tests: rule.tests,
      run: (input: string) => (rule.passthrough ? input : applyChain(rule.chain, input)),
    });
  }
  const chosen = suites.filter((suite) => options.rule === undefined || suite.id === options.rule);
  if (options.rule !== undefined && chosen.length === 0) {
    console.error(`[omc compress] no rule named ${options.rule}`);
    return 1;
  }
  let passed = 0;
  let failed = 0;
  for (const suite of chosen) {
    for (const test of suite.tests) {
      const actual = suite.run(test.input);
      if (actual === test.expected) {
        passed++;
        continue;
      }
      failed++;
      console.error(`[omc compress] ${suite.id}: test "${test.name}" failed: expected ${JSON.stringify(test.expected)}, got ${JSON.stringify(actual)}`);
    }
  }
  if (failed > 0 || failures.length > 0) return 1;
  console.log(`${passed} rule test(s) passed`);
  return 0;
}

export interface CompressDiscoverOptions {
  json?: boolean;
  // The stats options that --discover does not take: any of them is refused.
  since?: string;
  by?: string;
  csv?: boolean;
}

export interface CompressDiscoverPlace {
  /** The project directory; the working directory when omitted. */
  cwd?: string;
  /** The home directory of the user rules file and the trust file; the user home when omitted. The transcripts are read from CLAUDE_CONFIG_DIR. */
  home?: string;
}

interface DiscoverGroup {
  command: string | null;
  calls: number;
  bytes: number;
}

/**
 * `omc compress stats --discover`: the Bash commands of this project's session transcripts that no rule or filter cuts and
 * whose result is 1 KiB or more, grouped by their first two words, largest first (20 groups). A call without a result in its
 * transcript is left out and counted on stderr. When no call has a result, the calls are counted from the savings log instead:
 * the rows of the last 30 days with rule null, one group with no command names. Returns 1 when the options name a stats flag
 * (--since, --by or --csv), or when no transcript exists or the transcripts or the savings log cannot be read.
 */
export async function compressDiscoverCommand(
  options: CompressDiscoverOptions = {},
  place: CompressDiscoverPlace = {},
): Promise<number> {
  if (options.since !== undefined || options.by !== undefined || options.csv) {
    console.error('omc compress stats: --discover takes only --json; drop --since, --by and --csv');
    return 1;
  }
  const cwd = place.cwd ?? process.cwd();
  const dir = claudeProjectDir(cwd);
  const transcripts = transcriptFilesOf(dir);
  if (transcripts.length === 0) {
    console.error(`omc compress stats: no session transcripts in ${dir} (no transcript directory for this project under CLAUDE_CONFIG_DIR)`);
    return 1;
  }
  let groups: DiscoverGroup[];
  let header: string;
  try {
    const calls = await listBashCalls(transcripts);
    const paired = calls.filter((call) => call.resultBytes !== null);
    if (calls.length === 0 || paired.length > 0) {
      const unpaired = calls.length - paired.length;
      if (unpaired > 0) {
        console.error(`omc compress stats: ${unpaired} Bash call${unpaired === 1 ? '' : 's'} without a result in its transcript left out`);
      }
      const { rules } = loadCompressRules(pathsFor({ cwd }, place.home));
      const isCut = (command: string) => filterFor(command) !== null || findCompressRule(rules, { tool: 'Bash', command }) !== null;
      groups = groupUncutCalls(paired, isCut);
      header = 'Bash commands with no rule or filter, result 1 KiB or more, grouped by their first two words:';
    } else {
      const rows = readSavingsRows(savingsLogPath(getOmcRoot(resolveSessionStateAnchor(cwd))), windowStart('30d', Date.now()));
      const uncut = rows.filter((row: SavingsRow) => row.rule === null && row.tool === 'Bash' && row.before >= 1024);
      groups = [{ command: null, calls: uncut.length, bytes: uncut.reduce((sum: number, row: SavingsRow) => sum + row.before, 0) }];
      header = 'Transcript calls could not be paired with their results; counts from the savings log, rule null (no command names):';
    }
  } catch (error) {
    console.error(`omc compress stats: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (options.json) {
    console.log(JSON.stringify(groups, null, 2));
    return 0;
  }
  const lines = groups.map((group) => (group.command === null
    ? `  ${group.calls} calls, ${group.bytes} B`
    : `  ${group.command}: ${group.calls} calls, ${group.bytes} B`));
  console.log([header, ...lines].join('\n'));
  return 0;
}
