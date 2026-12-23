/**
 * Output filters per Bash command, run by the PostToolUse hook (scripts/post-tool-verifier.mjs) before the generic
 * compressor (scripts/lib/tool-output-compress.mjs). A filter is chosen by the command text. A compound or piped command
 * (`|`, `&&`, `;`, `&`, redirections, `$(`, backticks, newlines) and a command that starts with `rtk ` get no filter, so
 * their output reaches the model unchanged. A filter result is used only when it saves at least the generic minimum.
 */

import { Buffer } from 'node:buffer';

import { applyChain } from '../compress-rules.mjs';
import { COMPRESS_MIN_SAVED_BYTES, COMPRESS_MIN_SAVED_RATIO } from '../tool-output-compress.mjs';
import { CARGO_FILTERS } from './cargo.mjs';
import { DOCKER_FILTERS } from './docker.mjs';
import { GIT_FILTERS } from './git.mjs';
import { GROUPED_FILTERS } from './grouped.mjs';
import { JS_FILTERS } from './js-test.mjs';
import { PYTHON_FILTERS } from './python.mjs';
import { rtkRules } from './rtk-rules.mjs';

const COMPOUND = /[|&;<>`\n]|\$\(/;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g; // eslint-disable-line no-control-regex
// Larger results are not cut by a filter: the regexes run over every line with no time limit.
const MAX_FILTER_INPUT_BYTES = 4 * 1024 * 1024;

const filters = [];

/**
 * Adds a filter: `{ id, match, refuse, apply, fixtures }`; `refuse`, when set, is a RegExp without the g or y flag that keeps the filter off the commands it matches. `match` is a RegExp without the g or y flag, tested against the trimmed
 * command; `apply(text)` returns the cut text; `fixtures` lists `{ file, command }` samples under fixtures/command-output/.
 * The first registered filter whose `match` fits a command wins. Throws on invalid input or a repeated id.
 */
export function registerCommandFilter({ id, match, refuse, apply, fixtures }) {
  if (typeof id !== 'string' || id === '') throw new TypeError('a command filter needs an id');
  if (!(match instanceof RegExp) || match.global || match.sticky) {
    throw new TypeError(`command filter ${id} needs a RegExp match without the g or y flag`);
  }
  if (refuse !== undefined && (!(refuse instanceof RegExp) || refuse.global || refuse.sticky)) {
    throw new TypeError(`command filter ${id} needs a RegExp refuse without the g or y flag`);
  }
  if (typeof apply !== 'function') throw new TypeError(`command filter ${id} needs an apply function`);
  if (!Array.isArray(fixtures)) throw new TypeError(`command filter ${id} needs a fixtures array`);
  if (filters.some((filter) => filter.id === id)) throw new Error(`command filter ${id} is registered already`);
  filters.push({ id, match, refuse, apply, fixtures });
}

/** The filter for a command text: `{ id, apply }`, or null when no filter applies. */
export function filterFor(command) {
  registerRtkRules();
  if (typeof command !== 'string') return null;
  const text = command.trim();
  if (text === '' || COMPOUND.test(text) || text.startsWith('rtk ')) return null;
  const filter = filters.find((candidate) => candidate.match.test(text) && !candidate.refuse?.test(text));
  return filter ? { id: filter.id, apply: filter.apply } : null;
}

/** The registered filters, in the order they are tried. */
export function commandFilters() {
  registerRtkRules();
  return filters.slice();
}

/**
 * Cuts a tool result with the filter of its command. Returns `{ id, text }`, or null when no filter applies, the filter
 * throws, its result is empty (a passing run can filter to nothing, and the model must still see the raw output), or its
 * result saves less than the generic compressor requires (1 KiB and 20%). ANSI sequences are removed first. A result over
 * 4 MiB is not filtered.
 */
export function runCommandFilter(command, text) {
  const filter = filterFor(command);
  if (!filter) return null;
  if (Buffer.byteLength(text, 'utf8') > MAX_FILTER_INPUT_BYTES) return null;
  const plain = text.replace(ANSI, '');
  let out;
  try {
    out = filter.apply(plain);
  } catch {
    return null;
  }
  if (typeof out !== 'string' || out.trim() === '') return null;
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
