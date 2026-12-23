// Command families of the omc session discover command. A family is the first word of a simple shell command after its environment
// assignments and the wrappers of DEV_WRAPPERS (scripts/lib/shell-wrappers.mjs); for git, npm, pnpm, cargo, go and docker it is the
// first word with the subcommand after it. Commands joined by ;, &&, || or a pipe give one family per segment. Only the family is
// kept: the arguments of a command never leave this module. The same module decides which commands rtk would rewrite.

import { classifyWithRtk } from '../../../scripts/lib/rtk-rewrite.mjs';
import { tokenizeBash, wordValue } from '../../../scripts/lib/shell-parse.mjs';
import { DEV_WRAPPERS, wrapperTakesValue } from '../../../scripts/lib/shell-wrappers.mjs';

export const UNPARSED_FAMILY = 'unparsed';
export const ASSIGNMENT_FAMILY = '(assignment)';
// Distinct commands per discover run that are asked of rtk: the heaviest ones by result bytes.
export const CLASSIFY_LIMIT = 500;
// Exit codes of `rtk rewrite` that mean the command is rewritable (see scripts/lib/rtk-rewrite.mjs).
const REWRITABLE_CODES: ReadonlySet<number> = new Set([0, 3]);
// Exit codes of `rtk rewrite` the hook understands: 1 means no equivalent, 2 a deny rule. Any other code is no answer.
const RTK_ANSWER_CODES: ReadonlySet<number> = new Set([0, 1, 2, 3]);
const SECRET_PLACEHOLDER = '{{omc-secret:';
// A trivial command: rtk answers it with exit code 1 when it runs, and gives no answer (null) when it is not on PATH.
const PROBE_COMMAND = 'true';
const RTK_COMMAND = /^\s*rtk(\s|$)/;
const FAMILY_LIMIT = 10;

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
// A subcommand is kept only when it is a plain word; a path, a URL or a token with credentials is never printed.
const SUBCOMMAND = /^[a-z][a-z0-9-]*$/;
const SEPARATORS: ReadonlySet<string> = new Set([';', ';;', ';&', ';;&', '&&', '||', '|', '|&', '&', '(', ')', '\n']);
const SUBCOMMAND_TOOLS: ReadonlySet<string> = new Set(['git', 'npm', 'pnpm', 'cargo', 'go', 'docker']);
// Options that take a value before the subcommand, such as git -C DIR or docker --context NAME.
const VALUE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace'],
  docker: ['-H', '--host', '--context', '--config', '-c', '-l', '--log-level'],
  pnpm: ['-C', '--dir', '-F', '--filter'],
  npm: ['--prefix', '-w', '--workspace', '--registry'],
  cargo: ['--manifest-path', '--target-dir', '--config', '--color'],
};
// Shell words that open or close a construct and are not commands themselves: a for or case header, fi, done, esac, a brace.
const HEADER_KEYWORDS: ReadonlySet<string> = new Set(['for', 'select', 'case', 'function', 'in', 'fi', 'done', 'esac', '}']);
// Shell words that only lead a command: the command after them is the family.
const LEADING_KEYWORDS: ReadonlySet<string> = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', 'time']);
// Commands that change the shell state or the directory. They take no result bytes when a segment also runs a command.
const STATE_FAMILIES: ReadonlySet<string> = new Set(['cd', 'pushd', 'popd', 'export', 'set', 'unset']);

const baseName = (word: string): string => word.replace(/\/+$/, '').split('/').pop() ?? word;

// The words of a simple command without its leading assignments and wrappers; empty when nothing runs.
function commandWords(words: string[]): string[] {
  let at = 0;
  for (;;) {
    while (at < words.length && ASSIGNMENT.test(words[at])) at += 1;
    if (at >= words.length) return [];
    const spec = Object.hasOwn(DEV_WRAPPERS, baseName(words[at])) ? DEV_WRAPPERS[baseName(words[at])] : null;
    if (!spec) return words.slice(at);
    at += 1;
    while (at < words.length && words[at].startsWith('-')) {
      const option = words[at];
      at += 1;
      if (option === '--') break;
      if (wrapperTakesValue(spec.val, option)) at += 1;
    }
    at += spec.skip ?? 0;
  }
}

function familyOf(words: string[]): string {
  const name = baseName(words[0]);
  if (!SUBCOMMAND_TOOLS.has(name)) return name;
  const values = VALUE_OPTIONS[name] ?? [];
  for (let i = 1; i < words.length; i += 1) {
    if (values.includes(words[i])) {
      i += 1;
      continue;
    }
    if (words[i].startsWith('-')) continue;
    return SUBCOMMAND.test(words[i]) ? `${name} ${words[i]}` : name;
  }
  return name;
}

// Whether rtk rewrites each of the CLASSIFY_LIMIT heaviest distinct commands, keyed by command text. Commands that already start with
// rtk are not asked. A command whose answer failed (rtk timed out or crashed, or exited with a code the hook does not know) is kept
// with the value null, not as false. Null overall when rtk cannot run at all, which a trivial probe command tells apart from one failed answer.
export function rewritableVerdicts(calls: ReadonlyArray<{ command: string; resultBytes: number }>): Map<string, boolean | null> | null {
  const weight = new Map<string, number>();
  for (const call of calls) weight.set(call.command, (weight.get(call.command) ?? 0) + call.resultBytes);
  const heaviest = [...weight.entries()]
    .filter(([command]) => !RTK_COMMAND.test(command))
    .sort(([a, weightA], [b, weightB]) => weightB - weightA || (a < b ? -1 : 1))
    .slice(0, CLASSIFY_LIMIT);
  const verdicts = new Map<string, boolean | null>();
  let asked = false;
  let probed = false;
  for (const [command] of heaviest) {
    // The hook never sends a command with a secret placeholder to rtk, so rtk does not rewrite it.
    if (command.includes(SECRET_PLACEHOLDER)) {
      verdicts.set(command, false);
      continue;
    }
    const { code, rewritten } = classifyWithRtk(command);
    asked = true;
    // The probe runs once, after the first missing answer, so a run where rtk answers never spends a call on it.
    if (code === null && !probed) {
      probed = true;
      if (classifyWithRtk(PROBE_COMMAND).code === null) return null;
    }
    verdicts.set(command, code === null || !RTK_ANSWER_CODES.has(code) ? null : isRewrite(command, code, rewritten));
  }
  // When every command was skipped before rtk was asked, the probe is the only way to tell a missing rtk from a skipped run.
  if (!asked && heaviest.length > 0 && classifyWithRtk(PROBE_COMMAND).code === null) return null;
  return verdicts;
}

// The hook's decision (rewriteBashCommand in scripts/lib/rtk-rewrite.mjs): a rewrite needs exit code 0 or 3 and a printed command that
// differs from the original. The exit code alone is not enough: code 0 with the same text rewrites nothing.
function isRewrite(command: string, code: number, rewritten: string | null): boolean {
  return REWRITABLE_CODES.has(code) && rewritten !== null && rewritten !== command;
}

export interface FamilyTotal {
  name: string;
  // Simple commands of this family; a joined command counts once per segment.
  commands: number;
  // Result bytes of the calls whose first segment that is not a state change (cd, export, ...) is this family.
  bytes: number;
}

export interface DiscoverTotals {
  commands: number;
  resultBytes: number;
  rewritable: number | null;
  rewritableBytes: number | null;
  // Distinct commands, rtk excluded, of all the calls; with more than CLASSIFY_LIMIT only the heaviest were asked.
  distinct: number;
  // Asked commands rtk gave no answer for; null when rtk was not asked.
  unanswered: number | null;
  // Share of the calls whose command already starts with rtk.
  adoption: number;
  families: FamilyTotal[];
}

export interface DiscoverReport extends DiscoverTotals {
  sessions: number;
  podagenci: { commands: number; resultBytes: number };
}

// Totals of the Bash calls of the main transcripts. rewritable counts the calls whose command has a true verdict; both rewritable fields
// are null when verdicts is null (rtk was not asked).
export function discoverTotals(
  calls: ReadonlyArray<{ command: string; resultBytes: number }>,
  verdicts: Map<string, boolean | null> | null,
): DiscoverTotals {
  let resultBytes = 0;
  let adopted = 0;
  let rewritable = 0;
  let rewritableBytes = 0;
  const families = new Map<string, FamilyTotal>();
  for (const call of calls) {
    resultBytes += call.resultBytes;
    if (RTK_COMMAND.test(call.command)) adopted += 1;
    if (verdicts?.get(call.command) === true) {
      rewritable += 1;
      rewritableBytes += call.resultBytes;
    }
    const names = commandFamilies(call.command);
    // The bytes go to the first family that does real work, so `cd repo && npm test` is counted under npm.
    const byteFamily = names.findIndex((name) => !STATE_FAMILIES.has(name));
    for (let index = 0; index < names.length; index += 1) {
      const total = families.get(names[index]) ?? { name: names[index], commands: 0, bytes: 0 };
      total.commands += 1;
      if (index === (byteFamily === -1 ? 0 : byteFamily)) total.bytes += call.resultBytes;
      families.set(names[index], total);
    }
  }
  const distinct = new Set(calls.map((call) => call.command).filter((command) => !RTK_COMMAND.test(command))).size;
  return {
    commands: calls.length,
    resultBytes,
    rewritable: verdicts === null ? null : rewritable,
    rewritableBytes: verdicts === null ? null : rewritableBytes,
    distinct,
    unanswered: verdicts === null ? null : [...verdicts.values()].filter((value) => value === null).length,
    adoption: calls.length === 0 ? 0 : adopted / calls.length,
    families: [...families.values()]
      .sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : 1))
      .slice(0, FAMILY_LIMIT),
  };
}

function formatBytes(count: number): string {
  return `${count} ${count === 1 ? 'byte' : 'bytes'}`;
}

export function formatDiscover(report: DiscoverReport): string {
  // A lower bound when only the heaviest commands were asked, and the commands rtk did not answer are named as such.
  const rewritable = report.rewritable === null
    ? 'not checked (rtk not on PATH or --no-rtk)'
    : `${report.rewritable} commands, ${formatBytes(report.rewritableBytes ?? 0)}`
      + (report.unanswered ? `, ${report.unanswered} not answered by rtk` : '')
      + (report.distinct > CLASSIFY_LIMIT ? ` (first ${CLASSIFY_LIMIT} of ${report.distinct} distinct commands asked)` : '');
  const lines = [
    `sessions: ${report.sessions}`,
    `commands: ${report.commands}, result ${formatBytes(report.resultBytes)}`,
    `rewritable by rtk: ${rewritable}`,
    `adoption (commands starting with rtk): ${Math.round(report.adoption * 100)}%`,
    `subagents: ${report.podagenci.commands} commands, result ${formatBytes(report.podagenci.resultBytes)}`,
    'families by result bytes:',
  ];
  for (const family of report.families) {
    lines.push(`  ${family.name}: ${family.commands} commands, ${formatBytes(family.bytes)}`);
  }
  return lines.join('\n');
}

// One family per simple command of a Bash text, in order. A text the tokenizer cannot read gives the unparsed family.
export function commandFamilies(command: string): string[] {
  const parsed = tokenizeBash(command);
  if (parsed.errors.length > 0) return [UNPARSED_FAMILY];
  const segments: string[][] = [[]];
  for (const token of parsed.tokens) {
    if (token.type === 'op' && SEPARATORS.has(token.value)) {
      segments.push([]);
    } else if (token.type === 'word') {
      segments[segments.length - 1].push(wordValue(token, command));
    }
  }
  const families: string[] = [];
  for (const segment of segments) {
    let words = segment;
    while (words.length > 0 && LEADING_KEYWORDS.has(words[0])) words = words.slice(1);
    if (words.length === 0 || HEADER_KEYWORDS.has(words[0])) continue;
    const simple = commandWords(words);
    families.push(simple.length === 0 ? ASSIGNMENT_FAMILY : familyOf(simple));
  }
  return families;
}
