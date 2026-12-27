/**
 * Output filters per Bash command, run by the PostToolUse hook (scripts/post-tool-verifier.mjs) before the generic
 * compressor (scripts/lib/tool-output-compress.mjs). A filter is chosen by the command text, after a trailing `2>&1` and a
 * leading `cd <dir> &&` are taken off: neither changes what a filter reads. A compound or piped command (`|`, `&&`, `;`, `&`,
 * redirections, `$(`, backticks, newlines) and a command that starts with `rtk ` get no filter, so their output reaches the
 * model unchanged. A filter result is used only when it saves at least the generic minimum. A filter with `defaultOn` is the
 * only kind that runs when OMC_COMPRESS_OUTPUT is unset.
 */

import { Buffer } from 'node:buffer';

import { applyChain } from '../compress-rules.mjs';
import { COMPRESS_MIN_SAVED_BYTES, COMPRESS_MIN_SAVED_RATIO, isErrorOrSummary } from '../tool-output-cut.mjs';
import { CARGO_FILTERS } from './cargo.mjs';
import { DOCKER_FILTERS } from './docker.mjs';
import { GIT_FILTERS } from './git.mjs';
import { GROUPED_FILTERS } from './grouped.mjs';
import { JS_FILTERS } from './js-test.mjs';
import { PYTHON_FILTERS } from './python.mjs';
import { rtkRules } from './rtk-rules.mjs';

const COMPOUND = /[|&;<>`\n]|\$\(/;
const STDERR_TAIL = /\s+2>&1$/;
const CD_PREFIX = /^cd\s+(?:"[^"]*"|'[^']*'|\S+)\s+&&\s+/;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g; // eslint-disable-line no-control-regex
// Larger results are not cut by a filter: the regexes run over every line with no time limit.
const MAX_FILTER_INPUT_BYTES = 4 * 1024 * 1024;

const filters = [];

/**
 * Adds a filter: `{ id, match, refuse, apply, fixtures, defaultOn }`; `refuse`, when set, is a RegExp without the g or y flag that keeps the filter off the commands it matches. `match` is a RegExp without the g or y flag, tested against the trimmed
 * command; `apply(text)` returns the cut text; `fixtures` lists `{ file, command }` samples under fixtures/command-output/; `defaultOn`, when true, marks the filter for the default set;
 * `isOwnLine(line)`, when set, says that a line the filter removes is its own progress or passed-test line, so losing it is not an error.
 * The first registered filter whose `match` fits a command wins. Throws on invalid input or a repeated id.
 */
export function registerCommandFilter({ id, match, refuse, apply, fixtures, defaultOn, isOwnLine }) {
  if (typeof id !== 'string' || id === '') throw new TypeError('a command filter needs an id');
  if (!(match instanceof RegExp) || match.global || match.sticky) {
    throw new TypeError(`command filter ${id} needs a RegExp match without the g or y flag`);
  }
  if (refuse !== undefined && (!(refuse instanceof RegExp) || refuse.global || refuse.sticky)) {
    throw new TypeError(`command filter ${id} needs a RegExp refuse without the g or y flag`);
  }
  if (typeof apply !== 'function') throw new TypeError(`command filter ${id} needs an apply function`);
  if (!Array.isArray(fixtures)) throw new TypeError(`command filter ${id} needs a fixtures array`);
  if (defaultOn !== undefined && typeof defaultOn !== 'boolean') throw new TypeError(`command filter ${id} needs a boolean defaultOn`);
  if (isOwnLine !== undefined && typeof isOwnLine !== 'function') throw new TypeError(`command filter ${id} needs an isOwnLine function`);
  if (filters.some((filter) => filter.id === id)) throw new Error(`command filter ${id} is registered already`);
  filters.push({ id, match, refuse, apply, fixtures, defaultOn: defaultOn === true, isOwnLine });
}

/** The filter for a command text: `{ id, apply, defaultOn }`, or null when no filter applies. */
export function filterFor(command) {
  registerRtkRules();
  if (typeof command !== 'string') return null;
  const text = command.trim().replace(STDERR_TAIL, '').replace(CD_PREFIX, '').trim();
  if (text === '' || COMPOUND.test(text) || text.startsWith('rtk ')) return null;
  const filter = filters.find((candidate) => candidate.match.test(text) && !candidate.refuse?.test(text));
  return filter ? { id: filter.id, apply: filter.apply, defaultOn: filter.defaultOn, isOwnLine: filter.isOwnLine } : null;
}

// Every error and summary line of the input must be in the output, trimmed and exactly, or with its text inside a reformatted line
// (a grouped path or a commit subject). A filter that loses one is not used, unless the filter's `isOwnLine` recognises the line
// as its own progress or passed-test line (a crate or test name that contains `error` is not an error line). The exact lookup
// comes first, so a long result stays fast.
function keepsErrorLines(input, out, isOwnLine) {
  const kept = new Set(out.split('\n').map((line) => line.trim()));
  for (const line of input.split('\n')) {
    const text = line.trim();
    if (text === '' || !isErrorOrSummary(line) || kept.has(text) || out.includes(text)) continue;
    if (isOwnLine?.(line) === true) continue;
    return false;
  }
  return true;
}

/** The registered filters, in the order they are tried. */
export function commandFilters() {
  registerRtkRules();
  return filters.slice();
}

/**
 * Cuts a tool result with the filter of its command. Returns `{ id, text }`, or null when no filter applies, the filter
 * throws, its result is empty (a passing run can filter to nothing, and the model must still see the raw output), or its
 * result saves less than the generic compressor requires (1 KiB and 20%), or it loses an error or summary line. With
 * `defaultOnly`, a filter that is not `defaultOn` applies to no command. ANSI sequences are removed first. A result over
 * 4 MiB is not filtered.
 */
export function runCommandFilter(command, text, { defaultOnly = false } = {}) {
  const filter = filterFor(command);
  if (!filter || (defaultOnly && !filter.defaultOn)) return null;
  if (Buffer.byteLength(text, 'utf8') > MAX_FILTER_INPUT_BYTES) return null;
  const plain = text.replace(ANSI, '');
  let out;
  try {
    out = filter.apply(plain);
  } catch {
    return null;
  }
  if (typeof out !== 'string' || out.trim() === '') return null;
  if (!keepsErrorLines(plain, out, filter.isOwnLine)) return null;
  const inputBytes = Buffer.byteLength(plain, 'utf8');
  const savedBytes = inputBytes - Buffer.byteLength(out, 'utf8');
  if (savedBytes < COMPRESS_MIN_SAVED_BYTES || savedBytes < inputBytes * COMPRESS_MIN_SAVED_RATIO) return null;
  return { id: filter.id, text: out };
}

for (const filter of [
  ...GIT_FILTERS,
  ...CARGO_FILTERS,
  ...JS_FILTERS,
  ...PYTHON_FILTERS,
  ...DOCKER_FILTERS,
  ...GROUPED_FILTERS,
]) {
  registerCommandFilter(filter);
}

// The rules ported from rtk run after the built-in filters, and a rule takes a command only when no built-in filter does. They are
// registered on the first lookup, not at import, so a hook process that cuts no result reads no rule file. A rule file that fails
// to load leaves out these rules only; the built-in filters still work. The failure is written to stderr once per process, and
// `rules test` and `stats --discover` report it as their own error, so it is never silent.
let rtkRegistered = false;

function registerRtkRules() {
  if (rtkRegistered) return;
  rtkRegistered = true;
  let rules;
  try {
    rules = rtkRules();
  } catch (error) {
    console.error(`[omc] command filter rules not loaded, built-in filters only: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  for (const rule of rules) {
    registerCommandFilter({
      id: rule.id,
      match: rule.match,
      apply: (text) => applyChain(rule.chain, text),
      fixtures: [{ file: rule.savings.file, command: rule.savings.command }],
    });
  }
}
