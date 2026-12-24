// Bash intercept rules (OMC_BASH_INTERCEPT, read by pre-tool-enforcer.mjs): a comma-separated list of rule names. Empty or unset turns the
// intercept off; an unknown name is ignored.
//
// Refusing rules stop the call with a reason that names the dedicated tool: cat (one file read with cat, head -N or tail -N goes to the
// Read tool), sed (sed -i and perl -i go to the Edit tool), search (grep -r and rg go to the Grep tool, find -name with no action goes to
// the Glob tool). Rewriting rules change the command text: tail (a two-segment pipeline ending in tail gets "set -o pipefail;" in front),
// tail-strip (a pipeline ending in a short tail loses that last segment), head (a pipeline ending in a head of 50 lines or more loses that
// last segment). tail and tail-strip exclude each other: when both are listed, tail is active.
//
// The caller decides the tool and the host (Bash only; not Codex, which has no Read or Edit tool). The rules read the command text only,
// and a text that splitSimpleCommands cannot read exactly is left alone.
//
// Exports: BASH_INTERCEPT_RULES; bashInterceptRules(env) -> { rules, conflict }; interceptCoveredCommands(rules) -> Set of command names;
// denyBashCommand(command, rules) -> { reason } | null; rewriteBashCommand(command, rules) -> { command, note } | null.

import process from 'node:process';
import { splitSimpleCommands } from './bash-segments.mjs';
import { parseGetopt, perlInPlaceFiles, sedInPlaceFiles, unwrapCommand } from './bash-write-targets.mjs';
import { tokenizeBash } from './shell-parse.mjs';

export const BASH_INTERCEPT_RULES = Object.freeze(['cat', 'sed', 'tail', 'tail-strip', 'head', 'search']);

const PREFIX = '[BASH INTERCEPT]';
const PIPEFAIL_NOTE = 'Command rewritten: "set -o pipefail" added so the pipeline reports the producer\'s exit code.';
const TAIL_STRIP_COUNT_LIMIT = 100; // a tail of this many lines or more is a request for a large end of the output: it stays
const HEAD_STRIP_COUNT_MIN = 50; // a head of fewer lines is a request for a short start of the output: it stays
const DEFAULT_COUNT = 10; // tail and head without a count print ten lines
// Producers that end on a signal when head closes the pipe, or that never end: removing the head would change what they do.
const HEAD_SIGNAL_PRODUCERS = new Set(['yes', 'tail', 'journalctl', 'watch', 'ping', 'dmesg', 'top', 'cat', 'find', 'seq', 'docker', 'kubectl', 'strings', 'od', 'xxd', 'base64', 'tr']);
const FOLLOW_OPTIONS = new Set(['-f', '-F', '--follow', '-w', '--watch']);
const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);
// The file names that xargs appends from its input: a placeholder, so that sed -i with no file among its words is still an in-place edit.
const XARGS_INPUT = '(xargs input)';
// The commands that a rule refuses, for the read-only role summary: the names left out of the Allowed list while the rule is on.
const COVERED_BY_RULE = { cat: ['cat', 'head', 'tail'], search: ['grep', 'rg', 'find'] };

// The active rules of OMC_BASH_INTERCEPT. conflict: tail and tail-strip are both listed, and tail-strip is dropped.
export function bashInterceptRules(env = process.env) {
  const rules = new Set((env.OMC_BASH_INTERCEPT ?? '').split(',').map((rule) => rule.trim()).filter((rule) => BASH_INTERCEPT_RULES.includes(rule)));
  const conflict = rules.has('tail') && rules.has('tail-strip');
  if (conflict) rules.delete('tail-strip');
  return { rules, conflict };
}

export function interceptCoveredCommands(rules) {
  return new Set([...rules].flatMap((rule) => COVERED_BY_RULE[rule] ?? []));
}

// The count of a tail or head form: NAME (default count), NAME -N or NAME -n N, with no other option; null for any other command.
function countOf(segment, name) {
  if (segment.redirects.length > 0) return null;
  const words = segment.words;
  if (words[0] !== name) return null;
  if (words.length === 1) return DEFAULT_COUNT;
  if (words.length === 2 && /^-\d+$/.test(words[1])) return Number(words[1].slice(1));
  if (words.length === 3 && words[1] === '-n' && /^\d+$/.test(words[2])) return Number(words[2]);
  return null;
}

// A read of one file that the Read tool does as well: cat FILE, or head or tail with -N or -n N before FILE. Paths under /dev/ and /proc/ pass.
function singleFileRead(segment) {
  if (segment.redirects.length > 0) return null;
  const words = segment.words;
  const ranged = words[0] === 'head' || words[0] === 'tail';
  let path = null;
  if (words[0] === 'cat' && words.length === 2) path = words[1];
  else if (ranged && words.length === 3 && /^-\d+$/.test(words[1])) path = words[2];
  else if (ranged && words.length === 4 && words[1] === '-n' && /^\d+$/.test(words[2])) path = words[3];
  if (path === null || path.startsWith('-') || path.startsWith('/dev/') || path.startsWith('/proc/')) return null;
  return { path, ranged };
}

function catReason(segments) {
  if (segments.length !== 1) return null;
  const read = singleFileRead(segments[0]);
  if (!read) return null;
  return read.ranged
    ? `${PREFIX} Use the Read tool for ${read.path}; its offset and limit parameters select the lines.`
    : `${PREFIX} Use the Read tool for ${read.path}.`;
}

// sed -i and perl -i, in any segment. A command fed by xargs gets the placeholder as its last operand, so that its file list is read from its input.
function inPlaceReason(segment) {
  const unwrapped = unwrapCommand(segment.words);
  if (!unwrapped) return null;
  const operands = unwrapped.xargs ? [...unwrapped.args, XARGS_INPUT] : unwrapped.args;
  if (unwrapped.name === 'sed' && sedInPlaceFiles(operands).length > 0) return `${PREFIX} sed -i edits files in place. Use the Edit tool for the change.`;
  if (unwrapped.name === 'perl' && perlInPlaceFiles(operands).length > 0) return `${PREFIX} perl -i edits files in place. Use the Edit tool for the change.`;
  return null;
}

function isRecursiveGrep(args) {
  const { shorts, longs } = parseGetopt(args, 'ABCDdefm');
  return shorts.includes('r') || shorts.includes('R')
    || longs.some((name) => name.length >= 4 && ('--recursive'.startsWith(name) || '--dereference-recursive'.startsWith(name)));
}

function searchReason(segments) {
  if (segments.length !== 1) return null;
  const words = segments[0].words;
  if (words[0] === 'rg') return `${PREFIX} Use the Grep tool instead of rg.`;
  if (words[0] === 'grep' && isRecursiveGrep(words.slice(1))) return `${PREFIX} Use the Grep tool instead of grep -r.`;
  if (words[0] === 'find' && words.some((w) => w === '-name' || w === '-iname') && !words.some((w) => FIND_ACTIONS.has(w))) {
    return `${PREFIX} Use the Glob tool instead of find -name.`;
  }
  return null;
}

// { reason } when a rule refuses the command text, else null. A text that splitSimpleCommands cannot read is not refused.
export function denyBashCommand(command, rules) {
  if (!rules.has('cat') && !rules.has('sed') && !rules.has('search')) return null;
  const split = splitSimpleCommands(command);
  if (!split.ok) return null;
  const { segments } = split;
  const reason = (rules.has('cat') && catReason(segments))
    || (rules.has('sed') && segments.map(inPlaceReason).find(Boolean))
    || (rules.has('search') && searchReason(segments));
  return reason ? { reason } : null;
}

// The command without its last segment, that is, without the "|" before it and the text after that pipe.
function withoutLastSegment(command) {
  const operators = tokenizeBash(command).tokens.filter((token) => token.type === 'op');
  return command.slice(0, operators[operators.length - 1].start).trimEnd();
}

// Producers whose output a closed head would stop: the first word of any of them, or a follow option anywhere in them.
function headStopsProducer(producers) {
  return producers.some((segment) => HEAD_SIGNAL_PRODUCERS.has(segment.words[0]) || segment.words.some((w) => FOLLOW_OPTIONS.has(w)));
}

// { command, note } when a rule rewrites the command text, else null. The text stays as written: the prefix or the removed segment is the only change.
export function rewriteBashCommand(command, rules) {
  if (command.includes('\n') || /\bpipefail\b/.test(command)) return null;
  const split = splitSimpleCommands(command);
  if (!split.ok) return null;
  const { segments } = split;
  const last = segments[segments.length - 1];
  if (segments.length < 2 || last.operatorBefore !== '|') return null;
  if (rules.has('tail') && segments.length === 2 && countOf(last, 'tail') !== null) {
    return { command: `set -o pipefail; ${command}`, note: PIPEFAIL_NOTE };
  }
  const tailCount = countOf(last, 'tail');
  if (rules.has('tail-strip') && tailCount !== null && tailCount < TAIL_STRIP_COUNT_LIMIT) {
    return { command: withoutLastSegment(command), note: 'Trailing "| tail" removed: full output is returned.' };
  }
  const headCount = countOf(last, 'head');
  if (rules.has('head') && headCount !== null && headCount >= HEAD_STRIP_COUNT_MIN && !headStopsProducer(segments.slice(0, -1))) {
    return { command: withoutLastSegment(command), note: 'Trailing "| head" removed: full output is returned.' };
  }
  return null;
}
