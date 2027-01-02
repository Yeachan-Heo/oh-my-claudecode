#!/usr/bin/env node

/**
 * PreToolUse Hook: git guardrails.
 *
 * Blocks destructive git operations from agent-driven Bash and Monitor calls
 * with an authority message. Both tools carry the command in tool_input.command. Two ways on:
 *   - OMC_GIT_GUARDRAILS=1                    (always on, any session)
 *   - an active unattended mode (ralph, autopilot, team, ultragoal)
 *     discovered from the mode state files    (dark-run default)
 * OMC_GIT_GUARDRAILS=0 always wins over both. Without either, the hook
 * exits silently. The git commit label is opt-in: an unattended mode does not
 * block it, only OMC_GIT_GUARDRAILS=1 does. A team worker under
 * OMC_TEAM_PR_FLOW=1 is held to the PR flow whatever OMC_GIT_GUARDRAILS says:
 * it pushes only its own branch and never merges (scripts/lib/pr-flow-guard.mjs).
 *
 * Blocked operations (exit code 2, stderr shown to the model):
 *   git push                      - publishing history is not an agent decision
 *   git reset --hard              - destroys uncommitted work
 *   git clean -f / --force        - destroys untracked files
 *   git branch -D                 - force-deletes a branch
 *   git checkout/restore .        - discards working-tree changes
 *   git checkout -f, switch -f|--discard-changes, checkout/restore --pathspec-from-file - discards working-tree changes
 *   git stash drop|clear          - removes stash entries
 *   git worktree remove --force   - removes a worktree that may hold changes
 *   git branch -f, -M, -C         - overwrites a branch that exists (a new name is allowed)
 *   git commit --no-verify, -n    - bypasses the pre-commit and commit-msg hooks (git merge, pull and rebase --no-verify, git am -n or --no-verify: the same bypass)
 *                                   (OMC_GIT_GUARDRAILS=1 only)
 *   omc checkpoint rollback --force - restores the tree and removes files made after the checkpoint
 *   omc graph approvals decide --rollback ID --force - the same rollback, after a denial
 *   omc undo                      - resets HEAD (a rollback of the last commit)
 *
 * A guardrail must bite to count: feed it a planted violation and watch it
 * block before trusting it in a session (see refit's landing rule).
 */

import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { readStdin } from './lib/stdin.mjs';
import { BOUNDED_GIT_TIMEOUT_MS } from './lib/bounded-git-timeout.mjs';
import { resolveSessionStatePathsForHook } from './lib/state-root.mjs';
import { SANDBOX_TOOL_PATTERN, sandboxRuns } from './lib/sandbox-guard.mjs';
import { isToolGroupEnabled } from './lib/tool-groups.mjs';
import { teamApiCommandHead } from './lib/team-api-text-command.mjs';
import {
  branchPresence,
  preserveBranchTips,
  preserveDirtyWorktree,
  preserveMaxBytesFromEnv,
  preserveModeFromEnv,
  preserveRefTips,
  stashSelectors,
} from './lib/preserve-worktree.mjs';
import { ansiValue, mapPowerShellString, powerShellAssignment, RESERVED_BEFORE_COMMAND, tokenizeBash, tokenizePowerShell, walkBashParts, walkParts, wordValue } from './lib/shell-parse.mjs';
import {
  commandName,
  envSplitText,
  EXPANDED_COMMAND,
  GIT_GLOBAL_VALUE_OPTIONS,
  INPUT_TEXT,
  isDescriptorName,
  isReplaced,
  POSITIONAL,
  POSIX_SHELL_OPTIONS,
  readShellOptions,
  replaceOption,
  SHELL_NAMES,
  SHELL_OPTIONS,
  shellWord,
  trapActionIndex,
  UNDECODED,
} from './lib/shell-options.mjs';
import { GIT_WRAPPERS, longOption, wrapperTakesValue } from './lib/shell-wrappers.mjs';
import { evaluatedTexts } from './lib/delivery-powershell.mjs';
import { prFlowContext, prFlowMessage, prFlowViolation, pushAllowed } from './lib/pr-flow-guard.mjs';

// The PR flow context of this call (scripts/lib/pr-flow-guard.mjs), set by main when a team worker runs under OMC_TEAM_PR_FLOW=1.
let activePrFlow = null;

export const LABELS = {
  push: 'git push',
  hardReset: 'git reset --hard',
  clean: 'git clean -f',
  forceDelete: 'git branch -D',
  checkout: 'git checkout . (working-tree discard)',
  restore: 'git restore . (working-tree discard)',
  checkoutForce: 'git checkout -f (discards local changes)',
  switchForce: 'git switch -f (discards local changes)',
  pathspecFromFile: 'git checkout/restore --pathspec-from-file (working-tree discard)',
  stashRemove: 'git stash drop/clear (removes stash entries)',
  worktreeForce: 'git worktree remove --force',
  branchOverwrite: 'git branch -f/-M/-C (overwrites a branch)',
  commit: 'git commit --no-verify',
  merge: 'git merge --no-verify',
  pull: 'git pull --no-verify',
  rebase: 'git rebase --no-verify',
  am: 'git am --no-verify',
  hookConfig: 'git hook bypass by config (core.hooksPath)',
  omcRollback: 'omc checkpoint rollback --force',
  omcUndo: 'omc undo',
};

// The cap on candidate shell text and option suffixes a command may expand to while its shell options are read.
// Text beyond it is refused, not parsed.
const MAX_SHELL_TEXT = 2_000_000;
const MAX_SHELL_TEXTS = 150_000;
// The cap on the words a pass copies while it scans a command's tail (a word after find or strace that names git or a shell copies the words after it).
const MAX_SCAN_WORK = 10_000_000;
// The cap on the characters of texts and inherited variables that the second detector serializes: a line with many nested texts and many variables
// carries every variable into every text, and the hook runner lets a guard that runs past its time limit through.
const MAX_INHERITED_WORK = 50_000_000;
// The time to read one command. The hook runner lets a guard that runs past its limit through, so a guard that cannot read the command in time gives it
// a label (TOO_SLOW_LABEL) instead. The runner's own limit (hookDeadline) comes first, less the time to copy the work tree.
const READ_LIMIT_MS = 12_000;
const COPY_MS = 4_000;
const ANSWER_MS = 1_000;
const TOO_SLOW_LABEL = 'text that takes too long to inspect';
// When the hook must have its answer. Set by main from the deadline the runner gives (OMC_HOOK_DEADLINE_MS); a module that imports the guard has no runner.
let hookDeadline = Infinity;
let activeBudget = null;
// Every budget of one reading ends at the deadline of the first.
function freshBudget() {
  const deadline = activeBudget?.deadline ?? Math.min(Date.now() + READ_LIMIT_MS, hookDeadline - COPY_MS);
  return { remaining: MAX_SHELL_TEXT, texts: MAX_SHELL_TEXTS, scan: MAX_SCAN_WORK, inherited: MAX_INHERITED_WORK, read: new Map(), branches: new Map(), deadline, functions: activeBudget?.functions ?? false, printers: activeBudget?.printers ?? false };
}
// Whether a command line defines a shell function: f() or function f. A function may source a here-document of a trap action (. /dev/stdin <<E), so
// such a line reads every trap action with a here-document whole (actionCommands). A word of the line that only looks like a definition gives the same reading: it may only add assignments.
// Any white space that \s matched before: the Unicode White_Space set, plus U+001C to U+001F and the byte order mark U+FEFF, which it does not.
const WHITE = '\\p{White_Space}\\u001c-\\u001f\\ufeff';
const FUNCTION_DEFINITION = new RegExp(`function[${WHITE}]|[^${WHITE};&|(){}][${WHITE}]*\\([${WHITE}]*\\)`, 'u');
// A definition of echo or printf as a shell function (echo() { ...; } or function echo). Such a function runs its arguments in its own way, so the
// words of echo and printf are not only words to print (namesWrittenBy, closesScope).
const PRINTER_DEFINITION = /(?:^|[\s;&|(){}'"])(?:function\s+)?(?:echo|printf)\s*\(\s*\)|\bfunction\s+(?:echo|printf)\b/;
// The budget of the reading of one command line: it records whether the line defines a function (functions) and whether it defines echo or printf as one
// (printers), and the readings inside it inherit that.
function commandBudget(command) {
  const budget = freshBudget();
  budget.functions = FUNCTION_DEFINITION.test(command);
  budget.printers = PRINTER_DEFINITION.test(command);
  return budget;
}
// Ends a reading that is past its deadline. Called for each command and each assignment read.
function checkTime() {
  if (activeBudget !== null && Date.now() > activeBudget.deadline) throw new RangeError(TOO_SLOW_LABEL);
}
// The budget of the reads that collect assignments ahead of the scan (inShellAssignments, writesConfigSource). One scan shares it: each level of a nested
// text reads the levels below it, so a budget per level would let a long eval chain outlast the hook's time limit. Past it, those reads assume the worst.
function collectorBudget() {
  if (activeBudget === null) return freshBudget();
  return (activeBudget.collector ??= freshBudget());
}
// Charges the words a tail scan copies to the budget of the pass; false once it is spent, and the scan is refused rather than finished.
function chargeScan(words) {
  if (activeBudget === null) return true;
  activeBudget.scan -= words;
  return activeBudget.scan >= 0;
}
// A copy of the inherited variables is charged to the budget of the pass, at about the cost of serializing them (assignedValues). A reader that may
// copy them for every command checks first whether the budget is spent, and refuses rather than copies.
function inheritedSpent() {
  return activeBudget !== null && activeBudget.inherited < 0;
}
// The time budget of all the snapshots of one command line, shared by its targets (the default of preserveDirtyWorktree for one snapshot).
const LINE_BUDGET_MS = 15000;
// A shell text that exceeds MAX_SHELL_TEXT: refused rather than allocated unboundedly.
const OVERSIZED = '\u0003';
const OVERSIZED_LABEL = 'shell text too large to inspect';
// The executables of the wrappers whose words are scanned (SCANNED) or read by parallelLabel (PARALLEL): not names of commands.
const SCANNED = '\u0002scan';
const PARALLEL = '\u0002parallel';
// The names of the omc command: the bin names of this package (package.json bin).
const OMC_NAMES = new Set(['omc', 'oh-my-claudecode', 'omc-cli']);
// The options of npx that take a value as the next word: the package to install (-p, --package) and the npm options of the run (registry, workspace,
// prefix, cache). npx -c TEXT is read as a shell text (commandStart).
const NPX_VALUE_OPTIONS = new Set(['-p', '--package', '-w', '--workspace', '--registry', '--prefix', '--cache']);
// The package runners run a package's command after their options: npx and bunx directly; npm exec, pnpm dlx and yarn dlx after their subcommand word.
const PACKAGE_RUNNERS = new Map([['npx', null], ['bunx', null], ['npm', 'exec'], ['pnpm', 'dlx'], ['yarn', 'dlx']]);
// node and bun run a script as their first word after their options. The plugin-only installs run the bridge and the bin of this package that way
// (skills document `node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs`). The options of node that take a value as the next word are listed; bun run takes the script after its word.
const SCRIPT_RUNTIMES = new Set(['node', 'bun']);
const RUNTIME_VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--input-type']);
// The script of the omc command in a plugin-only install: the bridge (bridge/cli.cjs) and the bin (bin/oh-my-claudecode.js) of this package.
const OMC_SCRIPT = /(^|[\\/])(bridge[\\/]cli\.cjs|bin[\\/]oh-my-claudecode\.js)$/i;
// The command name of a word, as commandStart reads it: the last part of a path, in lower case.
// A word that holds git as a word of its own: git, git.exe, a path that ends in one of them, or git between characters that are not word characters
// (a column of a value that a split would make a word). A word that holds git as shell text is read as text (holdsGit).
const GIT_WORD = /(^|[^A-Za-z0-9_])git(?![A-Za-z0-9_])/i;
// The same for a source value, where a brace is expanded too.
const EXPANDED_VALUE = /^~|[$`*?[{}]/;
// A source the guard does not read: the file form (::::), a file or a stream read as the input (-a in a short cluster, --arg-file, --pipe, --pipepart,
// --spreadstdin), or the separator that --arg-sep gives, which is not read here (its prefixes count).
const UNKNOWN_SOURCE = /^::::|^-[^-]*a|^--(a|pi|sp)/i;
// A word that runs its operands as a command or as a shell text: a shell, a wrapper, or one of the builtins that run their words.
const runsText = (word) =>
  SHELL_NAMES.has(commandName(word)) || Object.hasOwn(GIT_WRAPPERS, commandName(word)) || ['eval', 'exec', 'command', 'builtin'].includes(commandName(word));
// A separator of the sources: ::: and :::+, and the file form ::::, which begins with the same three colons.
const isSeparator = (word) => word.startsWith(':::');
// A number is the value of an option (-j 4, -l 0.5), not a word of the command.
const NUMBER = /^[-+]?(\d+(\.\d*)?|\.\d+)$/;
// A word that can be the command of a call: not a separator, not an option, and not a number.
const isCommandWord = (word) => !isSeparator(word) && !word.startsWith('-') && !NUMBER.test(word);
// A brace word alone: a replacement string (or the default {}) that is a value of the call, not part of a name.
const BRACE_ONLY = /^(\{[^{}]*\})+$/;
// Long options that define a replacement string. A prefix of one of them counts too (getopt reads a unique prefix as the option it abbreviates).
const REPLACEMENT_LONG = ['replace', 'rpl', 'er', 'extensionreplace', 'bnr', 'basenamereplace', 'dnr', 'dirnamereplace', 'bner', 'basenameextensionreplace', 'seqreplace', 'slotreplace', 'parens'];

const GUARDED_MODES = ['ralph', 'autopilot', 'team', 'ultragoal'];

// The state file and its project directory of the unattended run that blocked the current call (set by activeUnattendedMode).
let activeStatePath = null;
let activeStateDirectory = null;

// state_clear writes a short-lived cancel marker next to the state it clears, naming that state by the sha256 of its JSON text.
// Honour the marker only when it names this mode, is fresh, and names this exact state, so a leftover or untargeted marker
// cannot disable the guard for a later run. A state that has changed since the cancel no longer matches and stays guarded.
function cancelSignalEndsState(statePath, mode, state) {
  const signalPath = join(dirname(statePath), 'cancel-signal-state.json');
  if (!existsSync(signalPath)) return false;
  let signal;
  try {
    signal = JSON.parse(readFileSync(signalPath, 'utf8'));
  } catch {
    return false;
  }
  if (!signal || typeof signal !== 'object' || Array.isArray(signal)) return false;
  if (signal.active !== true || signal.mode !== mode) return false;
  const now = Date.now();
  const requestedAt = typeof signal.requested_at === 'string' ? Date.parse(signal.requested_at) : NaN;
  const expiresAt = typeof signal.expires_at === 'string' ? Date.parse(signal.expires_at) : NaN;
  if (!Number.isFinite(requestedAt) || requestedAt > now + 5_000) return false;
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return false;
  if (typeof signal.target_state_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(signal.target_state_sha256)) return false;
  return createHash('sha256').update(JSON.stringify(state)).digest('hex') === signal.target_state_sha256;
}

// What a refused hook bypass runs instead: the same command without the bypass.
function hookAdvice(label) {
  if (label === LABELS.hookConfig) {
    return 'Run the command without a core.hooksPath setting (-c, --config-env or GIT_CONFIG_*), or with its name written out literally when a variable builds it: the guard blocks skipping the hooks, not the command.';
  }
  return BYPASS_COMMANDS.find((spec) => spec.label === label || spec.undecodedLabel === label).advice;
}

function guardMessage(label, activeMode) {
  // A hook-bypass label is not a destructive operation: the command runs with its hooks.
  if (HOOK_LABELS.has(label)) {
    return [
      `Git guardrail: blocked "${label}".`,
      `You do not have authority to skip the git hooks. ${hookAdvice(label)}`,
      'Run it as its own command, not through xargs: under xargs the input can add the flag or the setting, and the guard does not read that input.',
    ].join('\n');
  }
  const lines = [
    `Git guardrail: blocked "${label}".`,
    'You do not have authority for this operation - it destroys or publishes state the user owns.',
  ];
  if (activeMode) {
    lines.push(
      `Guardrails are on by default while an unattended ${activeMode} run is active; set OMC_GIT_GUARDRAILS=0 to opt out, or ask the user to run this command.`,
    );
    if (activeStatePath) {
      lines.push(
        `The blocking state is ${activeStatePath}. The user cancels that run from ${activeStateDirectory}; do not delete the state file yourself.`,
      );
    }
  } else {
    lines.push(
      'Ask the user to run it themselves, or to explicitly approve it by setting OMC_GIT_GUARDRAILS=0 for this session.',
    );
  }
  return lines.join('\n');
}

// Translate PowerShell escapes before the Bash detectors can pair backticks
// across commands. Keep escaped punctuation literal, not shell syntax.
const PS_ESCAPES = { '0': '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
const quoteDoubleLiteral = value => /["$`\\]/.test(value) ? '\\' + value : value;
const normalizeVariable = token => /^\$\{[\w:]+\}$/.test(token) ? token : '${PSVariable}';
const isNullVariable = token => /^\$(?:null|\{null\})$/i.test(token);
const interpolateVariable = token => isNullVariable(token) ? '' : normalizeVariable(token);
const assignedForeachHeader = new RegExp(`${powerShellAssignment}\\s*foreach\\s*$`, 'iu');
const isBareBoundary = char => !char || /[\s;|&(){}<>=,]/.test(char);
const isWordFragment = part => ['single', 'double', 'here-single', 'here-double', 'group'].includes(part?.kind);
function decodePowerShellEscape(escaped) {
  if (escaped.length === 1) return PS_ESCAPES[escaped] ?? escaped;
  const point = Number.parseInt(escaped.slice(2, -1), 16);
  return point <= 0x10ffff ? String.fromCodePoint(point) : UNDECODED;
}
// After --%, only Windows double quotes and backslashes before them
// affect argument boundaries. Quote each resulting word for the Bash walker.
function nativeArguments(text) {
  const words = [];
  let word = '';
  let quoted = false;
  let started = false;
  for (let i = 3; i < text.length; i++) {
    if (!quoted && /[ \t]/.test(text[i])) {
      if (started) words.push(word);
      word = '';
      started = false;
      continue;
    }
    started = true;
    const start = i;
    while (text[i] === '\\') i++;
    const count = i - start;
    if (text[i] === '"') {
      word += '\\'.repeat(Math.floor(count / 2));
      if (count % 2) word += '"';
      else quoted = !quoted;
    } else if (count) {
      word += text.slice(start, i);
      i--; // Reprocess the next character, which may separate arguments.
    } else {
      word += text[i];
    }
  }
  if (started) words.push(word);
  return words.map(value => `'${value.replaceAll("'", "'\\''")}'`).join(' ');
}

const dataReference = /\$(?:[\p{L}\p{Nd}_:]+|\{[\p{L}\p{Nd}_:]+\})(?:\.[\p{L}\p{Nd}_]+|\[(?:-?\d+|\$[\p{L}\p{Nd}_:]+)\])*/u.source;
const arrayReference = new RegExp(`^${dataReference}$`, 'u');
const arrayNumber = /^[+-]?(?:0x[\da-f]+|0b[01]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i;
const indexStart = new RegExp(`${dataReference}\\[[ \\t]*$`, 'u');

// A literal index key is data. Represent it as a numeric index so assignment
// and array parsing see a single reference. Never swallow a substitution.
function foldLiteralIndexes(tokens) {
  const result = [];
  for (let i = 0; i < tokens.length; i++) {
    const part = tokens[i];
    const before = result.at(-1);
    const after = tokens[i + 1];
    if (part.closed && (part.kind === 'single' || (part.kind === 'double' && !part.text.includes('$(')))
        && before?.kind === 'code' && after?.kind === 'code'
        && indexStart.test(before.text) && /^[ \t]*\]/.test(after.text)) {
      before.text = before.text.trimEnd() + '0' + after.text.trimStart();
      i++;
    } else result.push(part);
  }
  return result;
}

// Peel only whole enclosing groups. The leading space puts the
// tokenizer in argument position without treating sibling groups as one.
function unwrapPowerShellGroups(body, depth) {
  for (let level = depth + 1; body.startsWith('('); level++) {
    const nested = tokenizePowerShell(` ${body}`, true)[1];
    if (nested?.kind !== 'group' || nested.text !== body) break;
    if (level >= 32) throw new RangeError(TOO_DEEP_LABEL);
    body = body.slice(1, -1).trim();
  }
  return body;
}

export function normalizePowerShell(command, depth = 0, argumentPosition = false, legacy = false) {
  // Never turn executable subexpressions into literal text at the recursion cap.
  if (depth >= 32) throw new RangeError(TOO_DEEP_LABEL);
  const expression = (body, asArgument = false) => normalizePowerShell(body, depth + 1, asArgument, legacy);
  const interpolate = body => {
    const parts = tokenizePowerShell(unwrapPowerShellGroups(body.trim(), depth)).filter(part =>
      part.kind !== 'comment' && !(part.kind === 'code' && /^[\s;]*$/.test(part.text)));
    // Splice one quoted value into the same Bash word. Keep actual pipelines
    // in a substitution so the walker still checks their commands.
    if (parts.length === 1 && parts[0].closed && parts[0].kind !== 'code') {
      return `"${expression(parts[0].text)}"`;
    }
    return `$(${expression(body)})`;
  };
  const blocks = [];
  function normalizePart({ kind, text, closed }, previous, next) {
    if (kind === 'native') return nativeArguments(text);
    if (kind === 'group') {
      // A quoted value is one literal argument. A pipeline also supplies one
      // argument, but its commands must remain visible to the shell walker.
      const array = text.startsWith('@(');
      const subexpression = text.startsWith('$(');
      let body = text.slice(array || subexpression ? 2 : 1, -1).trim();
      // The collection after "in" runs as a pipeline, not as loop-variable arguments.
      if (text.startsWith('(') && previous?.kind === 'code' && (
        /(?:^|[;{}\n])\s*(?::[\p{L}\p{Nd}_-]+\s+)?foreach\s*$/iu.test(previous.text)
        || assignedForeachHeader.test(previous.text)
      )) {
        body = body.replace(/^\$(?:[\p{L}\p{Nd}_:]+|\{[^{}]+\})\s+in\s+/iu, '');
      }
      body = unwrapPowerShellGroups(body, depth);
      const collectsOutput = array || subexpression;
      const parts = foldLiteralIndexes(tokenizePowerShell(body, true, collectsOutput)).filter(part => part.kind !== 'comment');
      // Empty arrays contribute no native arguments, not a placeholder word.
      if (collectsOutput && argumentPosition && parts.every(part => part.kind === 'code' && !part.text.trim())) return '';
      // Both @() and $() collect statement output as well as comma lists.
      // Keep variable slots in order; leave executable expressions to the walker.
      const quoted = parts.filter(part => ['single', 'double', 'here-single', 'here-double'].includes(part.kind));
      const commaList = parts.some(part => part.kind === 'code' && part.text.includes(','));
      const elements = (collectsOutput || commaList || isNullVariable(body)) && parts.flatMap((part, index) => {
        if (part.kind !== 'code') return [part];
        // Paired backticks are literal; only an unpaired one continues a line.
        const code = part.text.replace(/``|`(?:\r\n?|\n)/g, token => token === '``' ? token : '');
        // Casting a quoted string to string preserves its native argument.
        // Don't discard casts on executable expressions or unknown values.
        const next = parts[index + 1];
        const data = next?.closed && (next.kind === 'single' || next.kind === 'double')
          ? code.replace(/(^|[,;\r\n])[ \t]*\[(?:System\.)?String\][ \t]*$/i, '$1')
          : code;
        return data.split(/[\s,;]+/).filter(Boolean);
      });
      if (elements && elements.every(item => typeof item !== 'string' || arrayReference.test(item) || arrayNumber.test(item))) {
        // Native binding omits nulls, but not quoted strings or unknown variables.
        const values = elements.filter(item => !argumentPosition || typeof item !== 'string' || !isNullVariable(item))
          .map(item => {
            if (typeof item === 'string') return arrayNumber.test(item) ? item : normalizeVariable(item);
            // Preserve argument context when reparsing a bare group at offset zero.
            if (item.kind === 'group' && item.text.startsWith('(')) {
              return expression(` ${item.text}`, argumentPosition).slice(1);
            }
            return expression(item.text, argumentPosition);
          });
        // At a pipeline start (including an assignment RHS), the array is
        // data. Keep substitutions visible without inventing a command.
        return argumentPosition ? values.join(' ') : values.join(',');
      }
      const value = expression(body);
      return quoted.length === 1 && parts.every(part => part === quoted[0] || !part.text.trim()) ? value : `$(${value})`;
    }
    // Keep the escaped delimiter verbatim; only ASCII apostrophes need Bash escaping.
    if (kind === 'single') return closed ? `'${text.slice(1, -1).replace(/['‘’‚‛]{2}/g, pair => pair[1] === "'" ? "'\\''" : pair[1])}'` : text;
    if (kind === 'double') {
      // Decode doubled delimiters alongside escapes, never across a $() body.
      const literal = part => part.replace(/`\r?\n|`(u\{[\da-fA-F]{1,6}\}|.)|["“”„]{2}|\$(?=`|\[)|\\/gs, (token, escaped) => {
        if (escaped) return quoteDoubleLiteral(decodePowerShellEscape(escaped));
        if (token.startsWith('`')) return '';
        return quoteDoubleLiteral(token.at(-1));
      });
      const body = text.slice(1, closed ? -1 : undefined);
      return `"${mapPowerShellString(body, literal, interpolate, interpolateVariable)}${closed ? '"' : ''}`;
    }
    if (kind === 'here-single' || kind === 'here-double') {
      // A here-string's interior quotes are data. Only double here-strings
      // expand subexpressions, so retain their $() for the shell walker.
      // Only the line breaks framing the value belong to the delimiters.
      const content = text.slice(2, closed ? -2 : undefined).replace(/^[ \t]*(?:\r\n?|\n)/, '');
      const body = closed ? content.replace(/(?:\r\n?|\n)$/, '') : content;
      if (kind === 'here-single') return `'${body.replaceAll("'", "'\\''")}'`;
      // Quote the dollar before decoding an escaped opening parenthesis:
      // only mapPowerShellString should introduce executable substitutions.
      const literal = part => part.replace(/`(u\{[\da-fA-F]{1,6}\}|.)|\$(?=`|\[)|[\\`"]/gs, (token, escaped) =>
        quoteDoubleLiteral(escaped ? decodePowerShellEscape(escaped) : token));
      return `"${mapPowerShellString(body, literal, interpolate, interpolateVariable)}"`;
    }
    const translate = part => part.replace(/`\r?\n|`(u\{[\da-fA-F]{1,6}\}|.)|\\|\$(?=`)|\$\{(?:`.|[^}`])*\}|\$(?:[nN][uU][lL][lL])(?![\p{L}\p{Nd}_:.\u005b(])|\$\$|@\{|[{};=\n]|(?<!\S)\*>(?:>|&1)?/gsu, (token, escaped, offset) => {
      // Bash recognizes the redirect but would pass the stream selector as argv.
      if (token.startsWith('*>')) return token.slice(1);
      // Script blocks delimit commands even without spaces. Leave braced
      // variables, quoted text and backtick-escaped braces intact.
      if (token === '$$') return token;
      if (isNullVariable(token)) {
        const end = offset + token.length;
        const before = offset > 0 ? part[offset - 1] : previous;
        const after = end < part.length ? part[end] : next;
        const standalone = (typeof before === 'string' ? isBareBoundary(before) : !isWordFragment(before))
          && (typeof after === 'string' ? isBareBoundary(after) : !isWordFragment(after));
        return standalone ? token : '';
      }
      if (token.startsWith('${')) return normalizeVariable(token);
      if (token === '$') return quoteDoubleLiteral(token);
      if (token === '@{' || token === '{' || token === '}') {
        if (token === '}') blocks.pop();
        else blocks.push(token === '@{' ? { key: true } : null);
        return ' ; ';
      }
      if (token === ';' || token === '\n' || token === '=') {
        // Only the first equals in a hashtable entry starts a value pipeline.
        const table = blocks.at(-1);
        if (table && token === '=' && table.key) {
          table.key = false;
          return ' ; ';
        }
        if (table && token !== '=') table.key = true;
        return token;
      }
      if (token === '\\') return '\\\\';
      if (!escaped) return '';
      const value = decodePowerShellEscape(escaped);
      return /[\w.-]/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
    });
    // PowerShell runs flow-control operands and assignment RHSs as pipelines. Strip prefixes only
    // at statement starts, not in command arguments or string literals.
    // A code token after a quoted argument can start with a literal dot pathspec.
    // Carry the preceding word across the anchored replacements, then remove it.
    const prefix = argumentPosition ? 'x' : '';
    const assignments = new RegExp(powerShellAssignment, 'gu');
    return (prefix + translate(text.replace(/\r\n?/g, '\n'))).replace(/(^|[;(\n])[ \t]*(?:return|throw|exit)[ \t]+/gi, '$1 ').replace(
      assignments,
      '$1 ',
    ).replace(/(^|[;|&(\n])[ \t]*\.[ \t]+/g, '$1 ')
      // Null native arguments disappear, but redirects still consume a target.

      .replace(/(?:(>[ \t]+)|[ \t])\$(?:null|\{null\})(?=\s|[;|&]|$)/gi,
        (match, redirect) => redirect ? match : ' ')
      // Location changes track the directory as cd, pushd and popd do: the -Path and -LiteralPath parameters are dropped.
      .replace(/(^|[;|&(\n])([ \t]*)(?:set-location|sl|chdir)(?![\p{L}\p{Nd}_.-])(?:[ \t]+-(?:literal)?path(?![\p{L}\p{Nd}_-]))?/giu, '$1$2cd')
      .replace(/(^|[;|&(\n])([ \t]*)push-location(?![\p{L}\p{Nd}_.-])(?:[ \t]+-(?:literal)?path(?![\p{L}\p{Nd}_-]))?/giu, '$1$2pushd')
      .replace(/(^|[;|&(\n])([ \t]*)pop-location(?![\p{L}\p{Nd}_.-])/giu, '$1$2popd')
      .slice(prefix.length);
  }
  // Comments are whitespace, including between an assignment target and '='.
  const parts = [];
  for (let part of foldLiteralIndexes(tokenizePowerShell(command, true))) {
    if (part.kind === 'comment') part = { kind: 'code', text: ' ' };
    if (part.kind === 'code' && parts.at(-1)?.kind === 'code') parts.at(-1).text += part.text;
    else parts.push(part);
  }
  return parts.map((part, index) => {
    checkTime();
    const value = normalizePart(part, parts[index - 1], parts[index + 1]);
    if (part.kind !== 'code') {
      if (legacy && argumentPosition && (value === "''" || value === '""')) return '';
      argumentPosition = true;
    } else {
      let i = value.length - 1;
      while (i >= 0 && /[ \t\r]/.test(value[i])) i--;
      // A grouped redirect destination must retain its slot even for $null.
      if (i >= 0) argumentPosition = !';|&(\n>'.includes(value[i]);
    }
    return value;
  }).join('');
}

// The commands of a hook input: the command of a Bash or PowerShell call, or the bash runs of a sandbox call. A sandbox tool of this server is
// judged only while the sandbox-run group is enabled; a sandbox tool of another server is not ours to judge. The here-document of a rendered
// team API command is report text that no shell runs, so only its command line is judged.
function commandsFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const toolName = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  if (SANDBOX_TOOL_PATTERN.test(toolName)) {
    if (!isToolGroupEnabled('sandbox-run', process.env.OMC_ENABLE_TOOLS, process.env.OMC_DISABLE_TOOLS)) return [];
    return sandboxRuns(toolName, payload.tool_input ?? payload.toolInput)
      .filter((run) => run.language === 'bash' && run.code !== '')
      .map((run) => run.code);
  }
  const toolInput = payload.tool_input;
  if (!toolInput || typeof toolInput !== 'object') return [];
  if (typeof toolInput.command !== 'string' || toolInput.command === '') return [];
  return [toolName === 'Bash' ? teamApiCommandHead(toolInput.command) : toolInput.command];
}

async function activeUnattendedMode(directory, sessionId) {
  activeStatePath = null;
  activeStateDirectory = null;
  if (!sessionId) return null;

  for (const mode of GUARDED_MODES) {
    try {
      const { readPath, writePath } = await resolveSessionStatePathsForHook(
        directory,
        mode,
        sessionId,
      );
      if (!readPath || !existsSync(readPath)) continue;
      const state = JSON.parse(readFileSync(readPath, 'utf8'));
      if (!state || state.active !== true) continue;

      const stateSessionId = state.session_id ?? state.sessionId;
      if (stateSessionId && stateSessionId !== sessionId) continue;
      if (readPath !== writePath && stateSessionId !== sessionId) {
        continue;
      }
      if (cancelSignalEndsState(readPath, mode, state)) continue;
      activeStatePath = readPath;
      activeStateDirectory = directory;
      return mode;
    } catch {
      // Unreadable or malformed state must not block a tool call.
    }
  }
  return null;
}

function backtickEnd(source, start) {
  for (let index = start + 1; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1;
    } else if (source[index] === '`') {
      return index;
    }
  }
  return -1;
}

function commandSubstitutionEnd(source, openingParen) {
  let depth = 1;
  let quote = null;

  for (let index = openingParen + 1; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];

    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      if (char === '\\') {
        index += 1;
      } else if (char === '"') {
        quote = null;
      } else if (char === '$' && next === '(') {
        depth += 1;
        index += 1;
      }
      continue;
    }

    if (char === '\\') {
      index += 1;
    } else if (char === "'") {
      quote = "'";
    } else if (char === '"') {
      quote = '"';
    } else if (char === '`') {
      const end = backtickEnd(source, index);
      if (end !== -1) index = end;
    } else if (char === '$' && next === '(') {
      depth += 1;
      index += 1;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  return -1;
}

// The words of a command of shellCommands that hold a substitution, by the command's array: the set holds the indices of those words. The words
// themselves stay as the splitter reads them (a substitution adds nothing); only the reading of a branch name uses the marks.
const substitutedWords = new WeakMap();

function shellCommands(source) {
  // Split shell command lists while keeping quoted arguments inside their word.
  const commands = [];
  const nestedSources = [];
  let words = [];
  let word = '';
  let wordStarted = false;
  let wordHasSubstitution = false;
  let marks = new Set();
  let quote = null;
  // Set when a $( or a backtick cannot be closed here. An apostrophe in a here-document body does that: bash reads the body as
  // data, this scan does not, so the text after the point is read as text, and no more substitutions are taken from it. The
  // second detector reads them, and it reads a quoted body as data.
  let unclosed = false;

  const flushWord = () => {
    if (!wordStarted) return;
    if (wordHasSubstitution) marks.add(words.length);
    words.push(word);
    word = '';
    wordStarted = false;
    wordHasSubstitution = false;
  };
  const flushCommand = () => {
    flushWord();
    if (words.length > 0) {
      commands.push(words);
      if (marks.size > 0) substitutedWords.set(words, marks);
    }
    words = [];
    marks = new Set();
  };

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    const next = source[i + 1];

    if (quote === "'") {
      if (char === "'") quote = null;
      else word += char;
      continue;
    }

    if (quote === '"') {
      if (char === '\\' && next !== undefined) {
        word += next;
        i += 1;
      } else if (char === '$' && next === '(') {
        const end = unclosed ? -1 : commandSubstitutionEnd(source, i + 1);
        if (end !== -1) {
          nestedSources.push(source.slice(i + 2, end));
          wordStarted = true;
          wordHasSubstitution = true;
          i = end;
        } else {
          unclosed = true;
          word += char;
        }
      } else if (char === '`') {
        const end = unclosed ? -1 : backtickEnd(source, i);
        if (end !== -1) {
          nestedSources.push(source.slice(i + 1, end));
          wordStarted = true;
          wordHasSubstitution = true;
          i = end;
        } else {
          unclosed = true;
          word += char;
        }
      } else if (char === '"') {
        quote = null;
      } else {
        word += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      wordStarted = true;
    } else if (char === '\\' && next !== undefined) {
      if (next !== '\n') {
        word += next;
        wordStarted = true;
      }
      i += 1;
    } else if (char === '$' && next === '(') {
      const end = unclosed ? -1 : commandSubstitutionEnd(source, i + 1);
      if (end !== -1) {
        nestedSources.push(source.slice(i + 2, end));
        wordStarted = true;
        wordHasSubstitution = true;
        i = end;
      } else {
        unclosed = true;
        word += char;
        wordStarted = true;
      }
    } else if (char === '`') {
      const end = unclosed ? -1 : backtickEnd(source, i);
      if (end !== -1) {
        nestedSources.push(source.slice(i + 1, end));
        wordStarted = true;
        wordHasSubstitution = true;
        i = end;
      } else {
        unclosed = true;
        word += char;
        wordStarted = true;
      }
    } else if (char === '#' && !wordStarted) {
      while (i < source.length && source[i] !== '\n') i += 1;
      flushCommand();
    } else if (char === '\n' || char === ';' || char === '|' || char === '&') {
      flushCommand();
      if ((char === '|' || char === '&') && next === char) i += 1;
    } else if (char === '(' || char === ')') {
      flushCommand();
    } else if (/\s/.test(char)) {
      flushWord();
    } else {
      word += char;
      wordStarted = true;
    }
  }

  flushCommand();
  for (const nestedSource of nestedSources) {
    appendAll(commands, shellCommands(nestedSource));
  }
  return commands;
}

// What the option word a of a wrapper does with the word after it: { text, attached } when a takes a value (text: the value is shell text;
// attached: the value is the rest of the word, null when it is the next word), undefined for any other word.
function wrapperOption(spec, a) {
  if (!a.startsWith('-')) return undefined;
  if (a.startsWith('--')) {
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    const attached = eq === -1 ? null : a.slice(eq + 1);
    if (wrapperTakesValue(spec.text ?? [], name)) return { text: true, attached };
    if (wrapperTakesValue(spec.val, name)) return { text: false, attached };
    return undefined;
  }
  // A cluster of short options: the first letter that takes a value takes the rest of the word, or the next word when it ends the cluster.
  // An optional-value letter (xargs -l, -e, -i; script -t) ends the scan without a value.
  for (let k = 1; k < a.length; k += 1) {
    const flag = `-${a[k]}`;
    const text = spec.text?.includes(flag) ?? false;
    if (text || spec.val.includes(flag)) return { text, attached: k < a.length - 1 ? a.slice(k + 1) : null };
    if (spec.opt?.includes(a[k])) return undefined;
  }
  return undefined;
}

// NAME=v, NAME+=v and NAME[i]=v: bash takes each as a prefix word before the command word. A subscript may nest or escape brackets,
// so it runs to the last `]` before the `=`. A word longer than 512 characters counts as an assignment when its name is followed by `[`, `=` or
// `+=`: the rest of the word is not read, so the test is linear in the word length, and a false match only blocks more.
const isAssignment = (word) =>
  (word.length > 512 ? /^[A-Za-z_][A-Za-z0-9_]*(\[|\+?=)/ : /^[A-Za-z_][A-Za-z0-9_]*(\[[\s\S]*\])?\+?=/).test(word);
// A NAME=value, NAME+=value or NAME[i]=value word (isAssignment) read as the name it sets and its value. The name of an append has no '+'; `append` tells it apart.
function assignmentOf(word) {
  checkTime();
  const eq = word.indexOf('=');
  const append = word[eq - 1] === '+';
  return { name: word.slice(0, append ? eq - 1 : eq), value: word.slice(eq + 1), append };
}
const joinTexts = (first, second) => (first === undefined ? second : `${first}\n${second}`);
// The shell text a text option runs: its value. For env -S the words after the option are the words env runs after the text, so they are
// quoted and added to it, each one kept as one word.
function wrapperText(name, tokens, i, option) {
  const value = option.attached ?? tokens[i + 1] ?? '';
  if (name !== 'env') return value;
  const rest = tokens.slice(option.attached === null ? i + 2 : i + 1).map(shellWord);
  return ['env', envSplitText(value), ...rest].join(' ');
}

// True for an option word that makes the words after the options a shell text (sudo -s, -i, --login, --shell): sudo joins them for the shell.
function shellOption(spec, a) {
  if (!spec.shell || !a.startsWith('-')) return false;
  if (a.startsWith('--')) return spec.shell.includes(a.split('=')[0]);
  for (let k = 1; k < a.length; k += 1) {
    if (spec.shell.includes(`-${a[k]}`)) return true;
    if (spec.val.includes(`-${a[k]}`)) return false; // the letter takes a value: the rest of the word is that value
  }
  return false;
}

// The wrapper at tokens[at] is skipped with its options and the operands before its command. The result: { index } of the word its command
// starts at; { text } for the shell text it runs (a text option, the words of watch); { lookup } for command -v and -V, which run nothing;
// { undecoded } for an option word that does not decode, since it may be an option the guard cannot read.
function skipWrapper(tokens, at, name, spec) {
  let i = at + 1;
  let lookup = false;
  let shell = false;
  let replace;
  for (; i < tokens.length; i += 1) {
    const a = tokens[i];
    if (a.includes(UNDECODED)) return { undecoded: true };
    if (a === '--') {
      i += 1;
      break;
    }
    if (spec.assign && isAssignment(a)) continue;
    if (!a.startsWith('-') || (a === '-' && name !== 'env')) break;
    if (name === 'command' && /^-[a-z]*[vV]/.test(a)) lookup = true;
    if (spec.replace) replace = replaceOption(spec, a, tokens[i + 1]) ?? replace;
    if (shellOption(spec, a)) shell = true;
    const option = wrapperOption(spec, a);
    if (option?.text) return { index: tokens.length, text: wrapperText(name, tokens, i, option) };
    if (option?.attached === null) i += 1;
  }
  if (lookup) return { lookup: true };
  if (spec.joined) return { index: tokens.length, text: tokens.slice(i).join(' ') };
  // sudo -s, -i, --login and --shell run the words after their options as a shell text, joined as sudo joins them.
  if (shell) return i < tokens.length ? { index: tokens.length, text: tokens.slice(i).join(' ') } : { index: tokens.length };
  // flock, script and su take their text option after their operands too (`flock FILE -c TEXT`): the options after the operands are read, and
  // the scan stops at the first word that is not an option, which starts the command.
  if (spec.text && name !== 'env') {
    for (let j = i + (spec.skip ?? 0); j < tokens.length && tokens[j].startsWith('-') && tokens[j] !== '--'; j += 1) {
      const option = wrapperOption(spec, tokens[j]);
      if (option?.text) return { index: tokens.length, text: wrapperText(name, tokens, j, option) };
      if (option?.attached === null) j += 1;
    }
  }
  return { index: i + (spec.skip ?? 0), replace };
}

// The assignments (NAME=v, NAME+=v, NAME[i]=v) and the keywords (if, then, do, !...) that stand before a command word. They repeat: `! A=1 git` is read as `A=1 git`.
function skipPrefix(tokens, index) {
  let start;
  do {
    start = index;
    while (isAssignment(tokens[index] ?? '')) index += 1;
    while (['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!'].includes(tokens[index])) index += 1;
  } while (index !== start);
  return index;
}

// The index of the first word after the options that start at `from`: an option of NPX_VALUE_OPTIONS takes the next word as its value.
function skipRunnerOptions(tokens, from) {
  let next = from;
  while (next < tokens.length && tokens[next].startsWith('-')) next += NPX_VALUE_OPTIONS.has(tokens[next]) ? 2 : 1;
  return next;
}

// The default {} is always a replace string: under xargs, a word with it is the input.
function commandStart(tokens) {
  checkTime();
  let index = skipPrefix(tokens, 0);

  let xargs = false;
  let wrapped = false; // a wrapper ran before the command: under xargs its operands can be the input, so the command it runs is not known
  let text; // the shell text the wrappers run, when they run one
  let trap = false; // whether a trap action contributes to the text
  let trapWord = tokens.length; // the trap command word's index: its action is an argument, not an assignment of this command
  let replace; // the replace string of xargs (-I, -i, --replace), when one is given
  while (index < tokens.length) {
    if (tokens[index].includes(UNDECODED)) return { executable: UNDECODED, index };
    // Under xargs the words of the input are arguments of the command, and a replace string can be its command word: what runs is unknown.
    if (xargs && isReplaced(tokens[index], replace)) return { executable: 'xargs', index, label: XARGS_LABEL };
    const executable = tokens[index].split(/[\\/]/).pop().toLowerCase();
    if (executable === 'git' || executable === 'git.exe')
      return { executable: 'git', index, xargs, text, replace };

    // A package runner runs its package's command after its options: `npx omc undo`, `npx -p oh-my-claude-sisyphus omc undo`, `npm exec -- omc undo`.
    // `npx -c TEXT` runs TEXT as a shell text.
    if (PACKAGE_RUNNERS.has(executable)) {
      const subcommand = PACKAGE_RUNNERS.get(executable);
      let next = index + 1;
      if (subcommand !== null) {
        next = skipRunnerOptions(tokens, next);
        if (tokens[next] !== subcommand) return { executable, index, xargs, text, replace };
        next += 1;
      }
      while (next < tokens.length && tokens[next].startsWith('-')) {
        if (tokens[next] === '-c' || tokens[next] === '--call' || tokens[next].startsWith('--call=')) {
          const call = tokens[next].startsWith('--call=') ? tokens[next].slice('--call='.length) : tokens.slice(next + 1).join(' ');
          // Under xargs the input is appended to the text, so what runs is not known.
          if (xargs) return { executable: 'xargs', index, label: XARGS_LABEL };
          return { executable: 'text', index: tokens.length, text: joinTexts(text, call) };
        }
        next += NPX_VALUE_OPTIONS.has(tokens[next]) ? 2 : 1;
      }
      if (!OMC_NAMES.has(commandName(tokens[next] ?? ''))) return { executable, index, xargs, text, replace };
      index = next;
      continue;
    }

    // node and bun run a script: the bridge or the bin of this package is the omc command, and its words are read by omcInvocation.
    if (SCRIPT_RUNTIMES.has(executable)) {
      let next = index + 1;
      while (next < tokens.length && tokens[next].startsWith('-')) next += RUNTIME_VALUE_OPTIONS.has(tokens[next]) ? 2 : 1;
      if (executable === 'bun' && tokens[next] === 'run') next += 1;
      if (next < tokens.length && tokens[next].includes(UNDECODED)) return { executable: UNDECODED, index: next };
      if (next < tokens.length && OMC_SCRIPT.test(tokens[next])) return { executable: 'omc', index: next, xargs, replace };
      return { executable, index, xargs, text, replace };
    }

    // The omc command: its words are read by omcInvocation (gitInvocation).
    if (OMC_NAMES.has(executable)) return { executable: 'omc', index, xargs, replace };

    // A brace group runs its commands, so its first word is the command: `{ git push; }`, `time { git push; }`, `{ A=1 git push; }`.
    if (executable === '{') {
      index = skipPrefix(tokens, index + 1);
      continue;
    }

    // A function definition runs its body when it is called, so the body is read as a command: `function f { git push; }`.
    if (executable === 'function') {
      index += 2;
      continue;
    }

    // coproc NAME { ...; } runs the group in the background: NAME is not a command.
    if (executable === 'coproc' && tokens[index + 2] === '{') {
      index += 2;
      continue;
    }

    // eval runs its words as a shell text, joined with a blank: `eval 'git push'`.
    if (executable === 'eval') {
      if (xargs) return { executable: 'xargs', index, label: XARGS_LABEL }; // the input is joined into the text that eval runs
      const words = tokens.slice(index + 1);
      if (words[0] === '--') words.shift();
      text = joinTexts(text, words.join(' '));
      break;
    }

    // trap runs its first operand as a shell text when a signal arrives or the shell exits: `trap 'git push' EXIT`.
    // A trap that sets no action is an ordinary command: its words are arguments, never assignments (trap -l X=status).
    const action = executable === 'trap' ? trapActionIndex(tokens.slice(index + 1)) : -1;
    if (action !== -1) {
      text = joinTexts(text, tokens[index + 1 + action]);
      trap = true;
      trapWord = index;
      break;
    }

    const spec = Object.hasOwn(GIT_WRAPPERS, executable) ? GIT_WRAPPERS[executable] : null;
    if (!spec) return { executable, index, xargs, text, replace };
    if (spec.parallel) return { executable: PARALLEL, index: index + 1, text };
    // The words of a scanned wrapper are read by scanLabel. Under xargs its words can be the input: the command it runs is not known.
    if (spec.scan) return xargs ? { executable: 'xargs', index, label: XARGS_LABEL } : { executable: SCANNED, index: index + 1, text, scanner: executable };
    if (spec.input) xargs = true;
    else if (xargs) wrapped = true;
    const skipped = skipWrapper(tokens, index, executable, spec);
    if (skipped.undecoded) return { executable: UNDECODED, index };
    if (skipped.lookup) return null;
    if (skipped.text !== undefined) {
      // Under xargs the input is appended to the shell text that the wrapper runs (its words are joined): what runs is not known.
      if (xargs) return { executable: 'xargs', index, label: XARGS_LABEL };
      text = joinTexts(text, skipped.text);
    }
    if (skipped.replace !== undefined) replace = skipped.replace;
    index = skipped.index;
    // time is a reserved word of bash: the `!` and the assignments after its options start its pipeline, as after `{` (`time ! git push`).
    if (executable === 'time') index = skipPrefix(tokens, index);
  }

  // Under xargs a wrapper with no command after its options runs the input as its command: `xargs env`, `xargs timeout 5`.
  if (xargs && wrapped) return { executable: 'xargs', index: tokens.length, label: XARGS_LABEL };
  return text === undefined ? null : { executable: 'text', index: trap ? trapWord : tokens.length, text, trap };
}

// The config keys that name the work tree or the repository a git command acts on (git reads config keys without regard to case).
const LOCATION_CONFIG = /^core\.(worktree|bare)(=|$)/i;

// The commands git runs as builtins (git --list-cmds=builtins, git 2.47). git runs a builtin in place of an alias of the same name, and matches the name
// exactly. A subcommand that is not one of them may be an alias that a setting the guard cannot read defines (unreadableConfig). A name missing here is
// refused, never allowed, so the list only has to name the builtins that the guard may let through.
const GIT_BUILTINS = new Set(
  `add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout
  checkout--worker checkout-index cherry cherry-pick clean clone column commit commit-graph commit-tree config count-objects credential credential-cache
  credential-cache--daemon credential-store describe diagnose diff diff-files diff-index diff-tree difftool fast-export fast-import fetch fetch-pack
  fmt-merge-msg for-each-ref for-each-repo format-patch fsck fsck-objects fsmonitor--daemon gc get-tar-commit-id grep hash-object help hook index-pack
  init init-db interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-index merge-ours
  merge-recursive merge-recursive-ours merge-recursive-theirs merge-subtree merge-tree mktag mktree multi-pack-index mv name-rev notes pack-objects
  pack-redundant pack-refs patch-id pickaxe prune prune-packed pull push range-diff read-tree rebase receive-pack reflog refs remote remote-ext remote-fd
  repack replace replay rerere reset restore rev-list rev-parse revert rm send-pack shortlog show show-branch show-index show-ref sparse-checkout stage
  stash status stripspace submodule--helper switch symbolic-ref tag unpack-file unpack-objects update-index update-ref update-server-info upload-archive
  upload-archive--writer upload-pack var verify-commit verify-pack verify-tag version whatchanged worktree write-tree`.split(/\s+/),
);

// The dashed commands that git ships beside its builtins (git-submodule and the scripts of the git package). git runs them before an alias of the same
// name, as it runs a builtin, so an alias of such a name is not read either.
const GIT_SHIPPED_COMMANDS = new Set(['filter-branch', 'instaweb', 'mergetool', 'quiltimport', 'request-pull', 'submodule']);
const runsBeforeAlias = (name) => GIT_BUILTINS.has(name) || GIT_SHIPPED_COMMANDS.has(name);

// inherited: the variables the text that holds this command assigns (the assignments of its other commands, an export before it). The alias lookup of a
// command that a scanning wrapper runs reads them too.
function gitInvocation(tokens, inherited = new Map()) {
  const command = commandStart(tokens);
  if (!command) return null;
  if (command.executable === UNDECODED) return { label: UNDECODED_LABEL };
  if (command.label) return { label: command.label };
  if (command.executable === SCANNED || command.executable === PARALLEL) {
    const label = command.executable === SCANNED ? scanLabel(tokens, command.index, inherited) : parallelLabel(tokens, command.index);
    return label ? { label } : null;
  }
  if (command.executable === 'omc') return omcInvocation(tokens, command);
  if (command.executable !== 'git') return null;
  let index = command.index + 1;
  // The directory options in the order git reads them: each -C with its value. --work-tree is not one: it moves the work tree, while the
  // repository that runs is still the one found from the directory (or named by --git-dir, which makes the target uncertain below).
  const chdirs = [];
  // --git-dir names a repository apart from the directory: the directory read for the target is not the repository that runs.
  let gitDir = false;
  // --work-tree names the tree that reset --hard, clean, checkout . and restore . act on, which the directory does not show. A core.worktree or
  // core.bare config value, given by -c or --config-env, names the same tree or repository, so it sets the same flag.
  let workTree = false;
  // The config settings in the order git reads them: { setting } for -c NAME=VALUE, { env } for --config-env NAME=VAR. aliasValues reads the aliases.
  const configs = [];

  while (index < tokens.length && tokens[index].startsWith('-')) {
    if (tokens[index].includes(UNDECODED)) return { label: UNDECODED_LABEL };
    if (tokens[index] === '--git-dir' || tokens[index].startsWith('--git-dir=')) gitDir = true;
    if (tokens[index] === '--work-tree' || tokens[index].startsWith('--work-tree=')) workTree = true;
    if (tokens[index] === '-c' || tokens[index] === '--config-env') {
      if (LOCATION_CONFIG.test(tokens[index + 1] ?? '')) workTree = true;
    } else if (tokens[index].startsWith('--config-env=') && LOCATION_CONFIG.test(tokens[index].slice('--config-env='.length))) {
      workTree = true;
    }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(tokens[index])) {
      // Under xargs the value and the subcommand after it can be the input: `git -C` with the input `. push` is `git -C . push`.
      if (index + 1 >= tokens.length) return command.xargs ? { label: XARGS_LABEL } : null;
      if (tokens[index] === '-C') chdirs.push(tokens[index + 1]);
      if (tokens[index] === '-c') configs.push({ setting: tokens[index + 1] });
      if (tokens[index] === '--config-env') configs.push({ env: tokens[index + 1] });
      index += 2;
    } else {
      if (tokens[index].startsWith('--config-env=')) configs.push({ env: tokens[index].slice('--config-env='.length) });
      index += 1;
    }
  }

  // Under xargs the subcommand can be a word of the input: without one of its own, or with a replace string, what runs is unknown.
  if (index >= tokens.length) return command.xargs ? { label: XARGS_LABEL } : null;
  if (tokens[index].includes(UNDECODED)) return { label: UNDECODED_LABEL };
  if (command.xargs && isReplaced(tokens[index], command.replace)) return { label: XARGS_LABEL };
  if (tokens[index] === GIT_ALIAS_UNKNOWN) return { label: ALIAS_LABEL };
  if (!chargeScan(tokens.length - index)) return { label: OVERSIZED_LABEL };
  // plain: no global option (-C, -c, --git-dir, ...), no option of a wrapper before git (env -C dir, sudo --chdir=dir, nice -n 5) and no xargs
  // input: the words after the subcommand are all of its arguments, and git runs in the directory of the hook.
  const wrapperOptions = tokens.slice(0, command.index).some((token) => token.startsWith('-'));
  const plain = index === command.index + 1 && !command.xargs && !wrapperOptions;
  return { subcommand: tokens[index], args: tokens.slice(index + 1), xargs: command.xargs, chdirs, gitDir, workTree, plain, index, configs };
}

// The git aliases. git reads a subcommand that is not a builtin as an alias when its config defines alias.<subcommand>: a -c NAME=VALUE or a
// --config-env NAME=VAR option of the command, or the GIT_CONFIG_KEY_n and GIT_CONFIG_VALUE_n variables the command text assigns (a prefix, an env
// word, or an export). The alias runs its value in place of the subcommand, with the words after it. A value that starts with '!' is a shell text.
// A builtin of the same name wins in git, so the words as they stand are read too (expandGitAliases).

// The label of a git alias the guard cannot read: its value is unknown, the shell may expand it, or its chain is longer than GIT_ALIAS_DEPTH.
export const ALIAS_LABEL = 'git alias to inspect';
// The subcommand that stands in for a refused alias. No git command has this word.
const GIT_ALIAS_UNKNOWN = '\u0003alias';
// The most expansions of one alias chain that are read. A longer chain is refused.
const GIT_ALIAS_DEPTH = 100;
// The words of an alias value as git splits them (split_cmdline): blanks separate words, and quotes and backslashes group and escape characters.
const ALIAS_WORD = /(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\])+/g;
const ALIAS_QUOTING = /'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])/g;
// A value the guard reads as it stands. The shell that runs git may expand a $ or a backtick in a value before git reads it, and the guard cannot tell
// a quoted $ from an unquoted one; an undecoded word is not known either. A value that is not set (null, a --config-env variable the command does not set) is unknown.
const knownAliasValue = (value) => value !== null && !value.includes(UNDECODED) && !/[$`]/.test(value);

// The words of an alias value, split as git splits them. Null when the value does not split cleanly (an unclosed quote, a trailing backslash) or has no word.
function splitAliasValue(value) {
  if (value.replace(ALIAS_WORD, '').trim() !== '') return null;
  const words = value.match(ALIAS_WORD);
  if (words === null) return null;
  return words.map((word) => word.replace(ALIAS_QUOTING, (_, single, double, escaped) => single ?? double?.replace(/\\([\s\S])/g, '$1') ?? escaped));
}

// The config a text writes or includes is marked here, as a pseudo-assignment: a git config write of an alias or an include, an include key of a setting,
// or a config file or home the text sets. A non-builtin subcommand of such a text may be an alias that a file the guard does not read defines, so it is refused
// (expandGitAliases). The name is not an environment variable.
const CONFIG_WRITTEN = '\u0003config';
const CONFIG_LOCATION_NAMES = ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG', 'HOME', 'XDG_CONFIG_HOME'];
// The keys that define an alias or include a file, in git config, in -c, or in a GIT_CONFIG_KEY_n. A key the guard cannot read may be one of them.
const SOURCE_KEY = /^(?:alias|include(?:if)?)\./i;
const INCLUDE_KEY = /^include(?:if)?\./i;
// The value of a setting that names an include: a plain value, or one still quoted as GIT_CONFIG_PARAMETERS writes it.
const INCLUDE_VALUE = /(?:^|')include(?:if)?\./i;
const CONFIG_READ_OPTIONS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '--list', '-l']);
const CONFIG_WRITE_OPTIONS = new Set(['--add', '--replace-all', '--unset', '--unset-all', '--rename-section', '--remove-section', '--edit', '-e']);

// The arguments of git config that write a key defining an alias or an include. A read (--get, --list) writes nothing, and a key with no value is a read.
function writesSourceKey(args) {
  if (args.some((arg) => CONFIG_READ_OPTIONS.has(arg))) return false;
  const keys = args.filter((arg) => !arg.startsWith('-'));
  const writes = keys.length >= 2 || args.some((arg) => CONFIG_WRITE_OPTIONS.has(arg));
  return writes && keys.some((key) => SOURCE_KEY.test(key) || unreadableName(key));
}

// Whether a simple command is a git config that writes such a key: the subcommand is the first word after the git options.
function configWrite(words) {
  const command = commandStart(words);
  if (command?.executable !== 'git') return false;
  let index = command.index + 1;
  while (index < words.length && words[index].startsWith('-')) {
    index += words[index] === '-c' || words[index] === '--config-env' || GIT_GLOBAL_VALUE_OPTIONS.has(words[index]) ? 2 : 1;
  }
  return words[index] === 'config' && writesSourceKey(words.slice(index + 1));
}

// Whether the git command at `from` reads an include: -c include.NAME=VALUE or --config-env include.NAME=VAR, with the value as its own word or not.
function includesSource(words, from) {
  return words.some(
    (word, index) =>
      index > from &&
      (/^--config-env=include(?:if)?\./i.test(word) || (/^(?:-c|--config-env)$/.test(words[index - 1]) && INCLUDE_KEY.test(word))),
  );
}

// A NAME=value word that sets a config location (a file, a system, or a home that git reads its config from), or an include: a GIT_CONFIG_KEY_n with
// an include key, or GIT_CONFIG_PARAMETERS with one.
function setsSourceWord(word) {
  if (!word.includes('=')) return false;
  const { name, value } = assignmentOf(word);
  if (CONFIG_LOCATION_NAMES.includes(name)) return true;
  if (/^GIT_CONFIG_KEY_\d+$/.test(name)) return INCLUDE_VALUE.test(value);
  return name === 'GIT_CONFIG_PARAMETERS' && INCLUDE_VALUE.test(value);
}

// The shell assignments that stay for the rest of the text: export, declare, typeset, local and readonly words, and a bare NAME=value (no command word).
const SHELL_ASSIGNING = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
const setsShellSource = (words) => (SHELL_ASSIGNING.has(words[0]) || words.every(isAssignment)) && words.some(setsSourceWord);

// Whether a simple command sets the config its git command reads: a location or an include in its prefix (HOME=x git ..., env HOME=x git ..., or the
// prefix of a find or a shell that runs git), or an include in the git options. A prefix of another command (docker run -e HOME=x) does not.
function setsSource(words) {
  const command = commandStart(words);
  if (command === null) return false;
  if (words.slice(0, command.index).some(setsSourceWord)) return true;
  return command.executable === 'git' && includesSource(words, command.index);
}

// The derived maps below are kept by the map they come from: a map does not change after assignedValues returns it.
// The variables of one simple command: the text's, plus CONFIG_WRITTEN when the command sets a config source of its own. The other commands of the text
// read the text's variables only.
const sourceAssigned = new WeakMap();
const configKeysOf = new WeakMap();
function ownAssigned(words, assigned) {
  if (assigned.has(CONFIG_WRITTEN) || !setsSource(words)) return assigned;
  let own = sourceAssigned.get(assigned);
  if (own === undefined) sourceAssigned.set(assigned, (own = new Map(assigned).set(CONFIG_WRITTEN, [''])));
  return own;
}

// Each GIT_CONFIG_KEY_n the variables hold, as [n, keys]. A line reads its variables for every git command, so they are searched once per map.
function configKeys(assigned) {
  let found = configKeysOf.get(assigned);
  if (found === undefined) {
    found = [...assigned].flatMap(([name, keys]) => {
      const number = /^GIT_CONFIG_KEY_(\d+)$/.exec(name)?.[1];
      return number === undefined ? [] : [[number, keys]];
    });
    configKeysOf.set(assigned, found);
  }
  return found;
}

// The words of a simple command that assign a variable: the NAME=value words before its command word (a prefix, or the words env reads), every NAME=value
// word of export, declare, typeset, local or readonly, and every word of a command with no command word. A NAME=value word after the command word is its
// argument: grep -rn GIT_CONFIG_KEY_0=core.hooksPath docs assigns nothing.
function assigningWords(words) {
  if (SHELL_ASSIGNING.has(inShellCommandWord(words))) return words.filter(isAssignment);
  const command = commandStart(words);
  return (command === null ? words : words.slice(0, command.index)).filter(isAssignment);
}

// The variables a command text assigns: each assigning word of its commands (see assigningWords). A name given more than once
// keeps every value, since the value in effect is not known. The values the text inherits (of the text a shell runs) come first.
// A text that assigns nothing gets the inherited map itself, so many such commands do not copy it each time.
function assignedValues(commands, inherited = new Map()) {
  const changed = new Map();
  const add = (name, value) => {
    let values = changed.get(name);
    if (values === undefined) {
      const known = inherited.get(name) ?? [];
      // One name can hold many values, so reading them is charged like a copy of the map.
      if (activeBudget !== null) activeBudget.inherited -= known.length * 10;
      changed.set(name, (values = new Set(known)));
    }
    values.add(value);
  };
  for (const words of commands) {
    for (const word of assigningWords(words)) {
      const { name, value, append } = assignmentOf(word);
      // NAME+=value appends to the value in effect, and the guard cannot read that value: the environment may set it, and the text may unset it before
      // the append. Composing the append with the values the text gives would be a guess, so the value is stored as unknown (UNDECODED), and the readers
      // of the name refuse it (unreadableConfig, hookConfigLabel).
      add(name, append ? UNDECODED + value : value);
    }
  }
  // Whether such a text ran before the git command is not known, so its value is stored as unknown (UNDECODED, or MAY_BE_SET for an eval text). The values it names are kept as well:
  // the delivery check reads them for the program a variable may hold (programReadings).
  for (const { name, value, append, inEval } of inShellAssignments(commands)) {
    add(name, inEval ? MAY_BE_SET : UNDECODED);
    add(name, append ? UNDECODED + value : value);
  }
  if (writesConfigSource(commands)) add(CONFIG_WRITTEN, '');
  // The same assignment read twice (the words of a command, and again through the inherited assignments that hold them) is one value.
  const grown = [...changed].filter(([name, values]) => values.size > (inherited.get(name)?.length ?? 0));
  if (grown.length === 0) return inherited;
  if (activeBudget !== null) activeBudget.inherited -= inherited.size * 10;
  const assigned = new Map(inherited);
  for (const [name, values] of grown) assigned.set(name, [...values]);
  return assigned;
}

// The assignments of the trap and eval texts of the commands: both run in this shell. A DEBUG action runs before each command after it, and a signal can
// arrive at any time. An EXIT action runs last, but its own commands and every other handler read what it assigns, so it counts as well. A here-document
// body is data, unless the text sources it.
function inShellAssignments(commands) {
  const previousBudget = activeBudget;
  activeBudget = collectorBudget();
  try {
    return inShellAssignmentsAt(commands, 0, 'line');
  } finally {
    activeBudget = previousBudget;
  }
}

// The names a command writes without a NAME=value word (namesWrittenBy): the NAME of NAME[i]=value, the variable of printf -v (-v NAME or -vNAME), each word
// after read, mapfile, readarray or getopts that names a variable (a subscript ends the name: p[0] writes p; read -aNAME names NAME), the NAME of for NAME, and the
// value of a NAME=VAR word of declare, typeset or local with a -n option (a nameref, whose target is the name written). read and mapfile with no name write REPLY
// and MAPFILE. The words read, mapfile, readarray, getopts and for do not count in a command whose first word is echo or printf: there they are arguments.
// A read names every later variable-like word (read p <<< git also names git): that adds an unknown value, never a missing one.
const READ_BUILTINS = new Set(['read', 'mapfile', 'readarray', 'getopts']);
const DEFAULT_READ_NAMES = new Map([
  ['read', 'REPLY'],
  ['mapfile', 'MAPFILE'],
  ['readarray', 'MAPFILE'],
]);
const DECLARE_BUILTINS = new Set(['declare', 'typeset', 'local']);
// A name with the subscript that may follow it: p[0] writes p.
const NAMED_WORD = /^([A-Za-z_]\w*)(?:\[[\s\S]*)?$/;
// A read option word: a dash and word characters (letters, digits, underscore), as read -rp, read -ap2 or read -n1.
const READ_OPTION_WORD = /^-\w+$/;
// The options of read that take a value in the next word (read -p PROMPT) or glued to them (read -pPROMPT): -d, -i, -n, -N, -p, -t, -u.
const READ_VALUE_LETTERS = 'dinNptu';
// The commands whose arguments are words to print: a read or for among them writes nothing.
const PRINTING_COMMANDS = new Set(['echo', 'printf']);
// For a read option word (-rp, -ap, -aarr): whether the next word is the value of one of its options (skipNext), and the name glued to -a (glued).
// A value option ends the word's options: its letter is the last one (-rp, the next word is the value) or the value starts after it (-pa, no next word).
// The first a of the word is the array option, so the name after it is the rest of the word. Each letter is read once: linear in the word length.
function readOption(word) {
  for (let k = 1; k < word.length; k += 1) {
    if (READ_VALUE_LETTERS.includes(word[k])) return { skipNext: k === word.length - 1, glued: null };
    if (word[k] === 'a') {
      const glued = /^a(\w+)$/.exec(word.slice(k));
      return { skipNext: false, glued: glued === null ? null : glued[1] };
    }
  }
  return { skipNext: false, glued: null };
}
function namesWrittenBy(words) {
  const names = [];
  const addName = (word) => {
    const named = word === undefined ? null : NAMED_WORD.exec(word);
    if (named === null) return false;
    names.push(named[1]);
    return true;
  };
  // A line that defines echo or printf as a function may run its words as commands, so they are not exempt from the reads of names.
  const printing = PRINTING_COMMANDS.has(words[0]) && activeBudget?.printers !== true;
  // The first read, mapfile, readarray or getopts of the command, and whether a name of its own follows it.
  let reader = null;
  let readerNamed = false;
  // The next word is the value of a read option (read -p PROMPT), so it names nothing.
  let skipValue = false;
  let printf = false;
  let declare = false;
  let nameref = false;
  words.forEach((word, i) => {
    const subscript = /^([A-Za-z_]\w*)\[/.exec(word);
    if (subscript !== null && isAssignment(word)) names.push(subscript[1]);
    if (word === 'printf') printf = true;
    else if (printf && word === '-v') addName(words[i + 1]);
    else if (printf && word.startsWith('-v')) addName(word.slice(2));
    if (!printing && reader === null && READ_BUILTINS.has(word)) reader = word;
    else if (reader !== null) {
      if (skipValue) skipValue = false;
      else if (reader === 'read' && READ_OPTION_WORD.test(word)) {
        const option = readOption(word);
        skipValue = option.skipNext;
        if (option.glued !== null) {
          names.push(option.glued);
          readerNamed = true;
        }
      } else if (addName(word)) readerNamed = true;
    }
    if (!printing && word === 'for') addName(words[i + 1]);
    if (DECLARE_BUILTINS.has(word)) {
      declare = true;
      nameref = false;
    } else if (declare && word.startsWith('-') && word.includes('n')) nameref = true;
    else if (nameref && isAssignment(word)) addName(assignmentOf(word).value);
  });
  if (reader !== null && !readerNamed && DEFAULT_READ_NAMES.has(reader)) names.push(DEFAULT_READ_NAMES.get(reader));
  return names;
}

// In a trap action every NAME=value word counts, wherever it stands, and so does each name namesWrittenBy finds: a group, a function or a condition can hold the export or eval that assigns it. In an
// eval text the assigning words count (assigningWords), unless the eval is in a text that a child process runs (bash -c).
// Such a text can set another trap or run another eval, so those texts are read as well, under the budget of this check. Past the budget or the depth limit
// every NAME=value of the text counts, once as written and once as an append, since the value may be cut at a quote: that may only add assignments.
// reading: what the commands are part of, 'line', 'action' (a trap action), 'eval' or 'child'.
function inShellAssignmentsAt(commands, depth, reading) {
  return commands.flatMap((words) => {
    const assigning = { action: () => words.filter(isAssignment), eval: () => assigningWords(words) }[reading]?.() ?? [];
    const own = [
      ...assigning.map((word) => ({ ...assignmentOf(word), inEval: reading === 'eval' })),
      ...(reading === 'action' ? namesWrittenBy(words).map((name) => ({ name, value: '', append: false, inEval: false })) : []),
    ];
    const command = commandStart(words);
    const text = command?.text;
    if (!text) return own;
    activeBudget.remaining -= text.length;
    if (depth >= GIT_ALIAS_DEPTH || activeBudget.remaining < 0) {
      const found = (text.match(/(?<![A-Za-z0-9_])[A-Za-z_]\w*\+?=[^\s;&|'"\\]*/g) ?? []).map(assignmentOf);
      // A trap action read this way also keeps the names its words write: namesWrittenBy over the words of this text (one level, no further reading).
      const written = reading === 'action' || command.trap ? shellCommands(text).flatMap(namesWrittenBy).map((name) => ({ name, value: '', append: false, inEval: false })) : [];
      return [...own, ...found, ...found.map((assignment) => ({ ...assignment, append: true })), ...written];
    }
    let inside = 'child';
    if (reading === 'action' || command.trap) inside = 'action';
    else if (reading !== 'child' && runsInShell(words)) inside = 'eval';
    return [...own, ...inShellAssignmentsAt(actionCommands(text), depth + 1, inside)];
  });
}

// The commands of a trap action or an eval text, without its here-document bodies. A text that sources a file may run a body in this shell (. /dev/stdin <<E), and one
// with a tokenizer error has no reliable tokens, so their lines are all read as commands: that may only add assignments. A text that runs eval or trap next to
// a here-document may run its body too, so such a text is read as a whole as well, and so is every such text of a command line that defines a function (commandBudget).
function actionCommands(text) {
  const parsed = tokenizeBash(text);
  const commands = parsedSubcommands(text, parsed.tokens, parsed.heredocs);
  const runsBody = parsed.heredocs.length > 0 && (activeBudget?.functions === true || commands.some(runsInShell));
  return parsed.errors.length > 0 || commands.some(sourcesFile) || runsBody ? shellCommands(text) : commands;
}

// Whether a text's commands write a config source, or run a shell text that does, at any depth (sh -c, bash -c, eval, trap, env -S). The git commands after
// it may run an alias the guard does not read, so they are refused as unknown (expandGitAliases). A text the guard cannot read is taken as writing one.
// A text a child process runs (sh -c, bash -c, env -S) changes only that process's variables and config, so there only a git config write counts. eval and
// trap run in this shell, so their assignments count. The texts are read under a budget of this check: the scan reads the same texts under its own budget and refuses
// one that is too large, so a text this check cannot read (OVERSIZED) is not taken as writing a source.
function writesConfigSource(commands) {
  const previousBudget = activeBudget;
  activeBudget = collectorBudget();
  try {
    return writesConfigSourceAt(commands, 0, false);
  } finally {
    activeBudget = previousBudget;
  }
}

// The wrappers that run their command in this shell: command, builtin and time. Another wrapper, sudo for one, runs its command in a child process, where an
// assignment does not reach the commands after it.
const IN_SHELL_WRAPPERS = new Set(['command', 'builtin', 'time']);

// Whether a simple command runs an eval or trap text in this shell: eval or trap is its command word, and the words before it are only assignments,
// keywords, a { group, and command, builtin or time with their options (command eval, builtin eval, time -p eval, { eval; }). Any other word before it
// makes it false.
function runsInShell(words) {
  const word = inShellCommandWord(words);
  return word === 'eval' || word === 'trap';
}

// Whether a simple command sources a file: . or source is its command word, not an argument (echo source) or a name to look up (command -v source).
function sourcesFile(words) {
  const word = inShellCommandWord(words);
  return word === '.' || word === 'source';
}

// The command word that runs in this shell; undefined for command -v and command -V, which only print what a name is.
// The words of a function definition before its body (function NAME) are skipped.
function inShellCommandWord(words) {
  let index = skipPrefix(words, words[0] === 'function' ? 2 : 0);
  while (words[index] === '{' || IN_SHELL_WRAPPERS.has(words[index])) {
    const wrapper = words[index];
    index += 1;
    while (wrapper !== '{' && index < words.length && words[index].startsWith('-')) {
      if (wrapper === 'command' && /^-[a-z]*v/i.test(words[index])) return undefined;
      index += 1;
    }
    index = skipPrefix(words, index);
  }
  return words[index];
}

function writesConfigSourceAt(commands, depth, child) {
  return commands.some((words) => {
    if (configWrite(words) || (!child && setsShellSource(words)) || depth >= GIT_ALIAS_DEPTH) return true;
    const text = shellCommand(words);
    if (text === null) return false;
    if (activeBudget.remaining < 0 || activeBudget.texts < 0 || activeBudget.scan < 0) return true;
    if (text.includes(OVERSIZED)) return false;
    if (text.includes(INPUT_TEXT) || text.includes(UNDECODED)) return true;
    const inShell = runsInShell(words);
    return writesConfigSourceAt(shellCommands(text), depth + 1, child || !inShell);
  });
}

// The aliases the variables of a command define, by lower-case name: each GIT_CONFIG_KEY_n with its GIT_CONFIG_VALUE_n, then GIT_CONFIG_PARAMETERS.
// A line reads its variables for every git command, so they are read once per map (like configKeys). Git reads an alias name without case, so alias.R defines r.
const variableAliasesOf = new WeakMap();
function variableAliases(assigned) {
  let found = variableAliasesOf.get(assigned);
  if (found === undefined) {
    found = new Map();
    for (const [number, keys] of configKeys(assigned)) {
      for (const key of keys) for (const value of assigned.get(`GIT_CONFIG_VALUE_${number}`) ?? []) defineAlias(found, key, [value]);
    }
    // GIT_CONFIG_PARAMETERS is the list of -c settings that git exports to the commands it runs (configParameterItems).
    for (const value of assigned.get('GIT_CONFIG_PARAMETERS') ?? []) {
      for (const item of configParameterItems(value) ?? []) {
        const eq = item.indexOf('=');
        if (eq !== -1) defineAlias(found, item.slice(0, eq), [item.slice(eq + 1)]);
      }
    }
    variableAliasesOf.set(assigned, found);
  }
  return found;
}

// Adds values to the list of the alias that key names (alias.NAME); another key adds nothing. The values are pushed in place, and their cost is charged.
function defineAlias(aliases, key, values) {
  checkTime();
  const match = /^alias\.(.+)$/i.exec(key);
  if (match === null) return;
  const name = match[1].toLowerCase();
  let list = aliases.get(name);
  if (list === undefined) aliases.set(name, (list = []));
  chargeAliases(values.length);
  for (const value of values) list.push(value);
}

// The cost of the aliases a reading stores is charged to the budget of the pass, at 10 per value, as a copy of the variables is (assignedValues). Once the
// budget is spent, the reading ends as it does past its time limit (checkTime).
function chargeAliases(count) {
  if (activeBudget === null) return;
  activeBudget.inherited -= count * 10;
  if (inheritedSpent()) throw new RangeError(TOO_SLOW_LABEL);
}

// The aliases a git command defines, by lower-case name, each with its values: the -c and --config-env settings of the command, then the variables
// (variableAliases). A command with no setting gets the map of the variables itself, which is not changed.
function aliasValues(invocation, assigned) {
  const variables = variableAliases(assigned);
  if (invocation.configs.length === 0) return variables;
  const aliases = new Map();
  for (const { setting, env } of invocation.configs) {
    if (setting !== undefined) {
      const eq = setting.indexOf('=');
      if (eq !== -1) defineAlias(aliases, setting.slice(0, eq), [setting.slice(eq + 1)]);
    } else {
      const eq = env.indexOf('=');
      if (eq !== -1) defineAlias(aliases, env.slice(0, eq), assigned.get(env.slice(eq + 1)) ?? [null]);
    }
  }
  // The values of the variables come after the settings, as git reads them. A name that both give appends them to its own list.
  for (const [name, values] of variables) {
    const own = aliases.get(name);
    if (own === undefined) {
      aliases.set(name, values);
    } else {
      chargeAliases(values.length);
      for (const value of values) own.push(value);
    }
  }
  return aliases;
}

// The entries of GIT_CONFIG_PARAMETERS. Git writes each entry as a shell word that reads key=value: the key and the value may each be quoted
// ('alias.r'='reset --hard', a quote inside is written '\''), or the whole entry is one quoted word ('alias.r=reset --hard'). The entries are separated
// by blanks. Null when the text is not such words.
const GIT_PARAMETER_WORD = /(?:'[^']*'|\\[\s\S]|[^\s'\\])+/g;
const GIT_PARAMETER_QUOTING = /'([^']*)'|\\([\s\S])|([^\s'\\]+)/g;
function configParameterItems(text) {
  if (text.replace(GIT_PARAMETER_WORD, '').trim() !== '') return null;
  return [...text.matchAll(GIT_PARAMETER_WORD)].map(([word]) =>
    word.replace(GIT_PARAMETER_QUOTING, (_, single, escaped, bare) => single ?? escaped ?? bare),
  );
}

// A name a shell may change before git reads it: a $ or a backtick, or an undecoded word. The guard does not expand a name, so it cannot read it.
const unreadableName = (name) => name.includes(UNDECODED) || /[$`]/.test(name);
// The mark of a variable that an eval text assigns (see assignedValues): the value in effect may be any of the values stored with it. Unlike another
// value with UNDECODED, it does not stand for a name or a value of its own.
const MAY_BE_SET = `${UNDECODED}\0`;
// A value the guard cannot read (an append, or MAY_BE_SET, see assignedValues): it holds UNDECODED.
const unknownValue = (value) => value.includes(UNDECODED);

// Whether a setting that may define an alias cannot be read: a -c setting or a --config-env setting without '=' or with a name that unreadableName
// refuses; a GIT_CONFIG_KEY_n with such a name, or with no GIT_CONFIG_VALUE_n in the text (its value comes from outside the command); a GIT_CONFIG_PARAMETERS
// the guard cannot split into key=value entries, or with an entry that has no '=' or such a name.
function unreadableConfig(invocation, assigned) {
  for (const { setting, env } of invocation.configs) {
    const text = setting ?? env;
    const eq = text.indexOf('=');
    if (eq === -1 || unreadableName(text.slice(0, eq))) return true;
    if (env !== undefined && (assigned.get(env.slice(eq + 1)) ?? []).some(unknownValue)) return true;
  }
  for (const [number, keys] of configKeys(assigned)) {
    const values = assigned.get(`GIT_CONFIG_VALUE_${number}`);
    if (keys.some(unreadableName) || values === undefined || values.some(unknownValue)) return true;
  }
  for (const value of assigned.get('GIT_CONFIG_PARAMETERS') ?? []) {
    if (unknownValue(value)) return true;
    const items = configParameterItems(value);
    if (items === null) return true;
    if (items.some((item) => item.indexOf('=') === -1 || unreadableName(item.slice(0, item.indexOf('='))))) return true;
  }
  return false;
}

// The commands the words of a git command may run: the words as they stand, then the command each alias of the subcommand expands to. The words
// as they stand come first, since a builtin of the same name runs in place of the alias.
function expandGitAliases(tokens, assigned, depth = 0) {
  // Only a git command has aliases. The words of a scanned wrapper are left to destructiveLabel, so they are scanned and charged to the budget once.
  if (commandStart(tokens)?.executable !== 'git') return [tokens];
  const invocation = gitInvocation(tokens, assigned);
  if (!invocation || invocation.subcommand === undefined) return [tokens];
  // A builtin, or a dashed command that git ships, runs in place of an alias of its name: the words are read as written.
  if (runsBeforeAlias(invocation.subcommand)) return [tokens];
  // A setting this guard cannot read, or a config write or source of this command (CONFIG_WRITTEN), may define the subcommand as an alias: refused.
  if (assigned.has(CONFIG_WRITTEN) || unreadableConfig(invocation, assigned)) return [unknownAlias(tokens, invocation)];
  const aliases = aliasValues(invocation, assigned);
  const values = aliases.get(invocation.subcommand.toLowerCase());
  if (values === undefined) return [tokens];
  if (substitutedWords.get(tokens)?.has(invocation.index)) return [tokens, unknownAlias(tokens, invocation)]; // not the name the shell runs
  // git reads one value per alias name. Several values, which the command gives in more than one place, are not read: each of them would branch the chain.
  if (values.length > 1) return [tokens, unknownAlias(tokens, invocation)];
  return [tokens, ...expandAliasValue(tokens, invocation, values[0], aliases, assigned, depth)];
}

// The words of a git command with the mark of a refused alias in place of its subcommand (gitInvocation refuses them).
const unknownAlias = (tokens, invocation) => spliceWords(tokens, invocation.index, [GIT_ALIAS_UNKNOWN]);

// The words of tokens with the word at index replaced by words; the substitution marks of the other words move with them.
function spliceWords(tokens, index, words) {
  const spliced = [...tokens.slice(0, index), ...words, ...tokens.slice(index + 1)];
  const marks = substitutedWords.get(tokens);
  if (marks) substitutedWords.set(spliced, new Set([...marks].filter((at) => at !== index).map((at) => (at < index ? at : at - 1 + words.length))));
  return spliced;
}

// The commands one value of an alias runs. A value git splits into words replaces the subcommand, and the words after it stay. A '!' value is a shell
// text run with the words after the alias as its arguments: git passes its config on to the commands it runs, so every alias the command defines is
// exported to that text first.
function expandAliasValue(tokens, invocation, value, aliases, assigned, depth) {
  if (invocation.xargs || depth >= GIT_ALIAS_DEPTH || !knownAliasValue(value)) return [unknownAlias(tokens, invocation)];
  if (value.startsWith('!')) {
    const defined = [...aliases].flatMap(([name, values]) => values.map((known) => [name, known]));
    if (!defined.every(([, known]) => knownAliasValue(known))) return [unknownAlias(tokens, invocation)];
    const exported = defined.map(
      ([name, known], i) => `GIT_CONFIG_KEY_${i}=${shellWord(`alias.${name}`)} GIT_CONFIG_VALUE_${i}=${shellWord(known)}`,
    );
    const text = [value.slice(1), ...invocation.args.map(shellWord)].join(' ');
    return [['sh', '-c', `export GIT_CONFIG_COUNT=${defined.length} ${exported.join(' ')}; ${text}`]];
  }
  const words = splitAliasValue(value);
  if (words === null) return [unknownAlias(tokens, invocation)];
  return expandGitAliases(spliceWords(tokens, invocation.index, words), assigned, depth + 1);
}

// The label of a git command read where a scanning wrapper finds it (scanLabel): the words as they stand, then each alias expansion, and the shell
// text a '!' alias runs.
// The '!' alias texts being read, one inside another: a text that runs its alias again is read one level deeper. Past GIT_ALIAS_DEPTH levels the chain
// is refused.
let aliasTextDepth = 0;
function aliasTextLabel(text, seen, assigned) {
  if (aliasTextDepth >= GIT_ALIAS_DEPTH) return ALIAS_LABEL;
  aliasTextDepth += 1;
  try {
    return textLabel(text, seen, assigned);
  } finally {
    aliasTextDepth -= 1;
  }
}

function aliasedLabel(tokens, assigned) {
  const [original, ...expanded] = expandGitAliases(tokens, assigned);
  const label = destructiveLabel(original, assigned);
  if (label) return label;
  for (const words of expanded) {
    const text = shellCommand(words);
    const expandedLabel = destructiveLabel(words, assigned) ?? (text === null ? null : aliasTextLabel(text, undefined, assigned));
    if (expandedLabel) return expandedLabel;
  }
  return null;
}

// The omc command discards work in three forms: `checkpoint rollback --force` (it restores the tree and the index and removes the files made after the
// checkpoint; without --force the command itself refuses a dirty tree), `graph approvals decide ... --rollback ID --force` (the same rollback, run when a
// denial is recorded), and `undo`, which resets HEAD. The words after the command name decide it.
// Under xargs the input can add words to the command, so a form the input can complete is refused whatever its static words are.
function omcInvocation(tokens, command) {
  const args = tokens.slice(command.index + 1);
  if (command.xargs && args.some((arg) => isReplaced(arg, command.replace))) return { label: XARGS_LABEL };
  const [subcommand, action] = args;
  if (subcommand === undefined) return command.xargs ? { label: XARGS_LABEL } : null;
  if (subcommand.includes(UNDECODED)) return { label: UNDECODED_LABEL };
  if (subcommand === 'undo') return { label: LABELS.omcUndo };
  if (subcommand === 'graph') {
    if (action !== 'approvals' || args[2] !== 'decide') return null;
    if (args.some((arg) => arg.includes(UNDECODED))) return { label: UNDECODED_LABEL };
    const rollback = args.some((arg) => arg === '--rollback' || arg.startsWith('--rollback='));
    // Under xargs the input can add the rollback or its flag.
    return command.xargs || (rollback && args.includes('--force')) ? { label: LABELS.omcRollback } : null;
  }
  if (subcommand !== 'checkpoint') return null;
  if (action === undefined) return command.xargs ? { label: XARGS_LABEL } : null;
  if (action !== 'rollback') return action.includes(UNDECODED) ? { label: UNDECODED_LABEL } : null;
  if (args.some((arg) => arg.includes(UNDECODED))) return { label: UNDECODED_LABEL };
  // Without --force the rollback refuses a dirty tree itself; under xargs the input can add the flag.
  return command.xargs || args.includes('--force') ? { label: LABELS.omcRollback } : null;
}

// The words of a scanned wrapper (find, strace, su, ...): its options are not read, so every word is read where it stands, and every hit is read,
// not only the first. A git word starts a git command, a shell word starts its text, and any word that holds shell syntax is read as that text.
function scanLabel(tokens, from, inherited = new Map()) {
  if (inheritedSpent()) return OVERSIZED_LABEL;
  // The assignments of the text (inherited) and of the scanning command itself: a git command the wrapper runs reads the aliases they define.
  const assigned = ownAssigned(tokens, assignedValues([tokens], inherited));
  for (let j = from; j < tokens.length; j += 1) {
    const word = tokens[j];
    if (word.includes(UNDECODED)) return UNDECODED_LABEL;
    const name = word.split(/[\\/]/).pop().toLowerCase();
    // su, runuser and sg take the command text as --command=TEXT or -cTEXT (one word once the quotes are removed): that text is a shell text.
    const attached = /^--command=/.test(word) ? word.slice('--command='.length) : /^-c./.test(word) ? word.slice(2) : null;
    const copies = name === 'git' || name === 'git.exe' || SHELL_NAMES.has(name);
    if (copies && !chargeScan(tokens.length - j)) return OVERSIZED_LABEL;
    const label =
      (name === 'git' || name === 'git.exe' || name === 'npx' || OMC_NAMES.has(name) ? aliasedLabel(tokens.slice(j), assigned) : null) ??
      (SHELL_NAMES.has(name) ? shellLabel(tokens.slice(j), assigned) : null) ??
      parsedDestructiveLabel(word, undefined, assigned) ??
      (attached === null ? null : textLabel(attached, undefined, assigned));
    if (label && !isSkipped(label)) return label;
  }
  return null;
}

// parallel runs its command with the values of its sources appended, or with the values substituted for its replacement strings. Its options are not read:
// every word of the call counts. A word that holds git refuses the call whatever the command is (parallelLabel). The sources are read from the words: a source
// the guard does not read (::::, -a, --arg-file, --pipe, --arg-sep) makes the input unknown (parallelUnknownLabel).

// True when a word names git, or holds it as shell text: the word is decoded as the shell reads it (quotes, escapes, substitutions), and each word it decodes
// to is checked the same way. A word that decoding does not change is checked as it is.
function holdsGit(word) {
  if (GIT_WORD.test(word) || word.includes(UNDECODED)) return true;
  const parsed = tokenizeBash(word);
  return parsedSubcommands(word, parsed.tokens, parsed.heredocs).some((words) => words.some((w) => w !== word && holdsGit(w)));
}

// A word with replacement strings that make a name together: two of them (their values compose any text), or one whose fixed text a value completes to git:
// git in the fixed text, a text before the string that ends in g, gi or a slash (the value then begins with the rest), or a text after it that begins with t
// or it (the value then ends with the rest). A lone {} is the value itself, and the values are words of the call, which holdsGit reads.
function composesName(word) {
  const groups = word.match(/\{[^{}]*\}/g) ?? [];
  if (groups.length > 1) return true;
  if (groups.length === 0) return false;
  const [before, after] = word.split(/\{[^{}]*\}/);
  return /git|(\/|g|gi)$/i.test(before) || /git|^(t|it)/i.test(after);
}

// The replacement strings that the command of parallel defines before its words: the value attached to -I, -i or -kI (known), and whether a definition has its
// value apart from its word, or is a long option that defines one (unknown: any word of the command may hold the string).
function replacementDefinitions(command) {
  const known = [];
  let unknown = false;
  for (const word of command) {
    if (word.startsWith('--')) {
      const name = word.slice(2).split('=')[0].toLowerCase(); // getopt ignores the case of a long option
      if (name !== '' && REPLACEMENT_LONG.some((long) => long.startsWith(name))) unknown = true;
    } else if (/^-[^-]*?[Ii]/.test(word)) {
      const value = word.replace(/^-[^-]*?[Ii]/, '');
      if (value === '') unknown = true;
      else known.push(value);
    }
  }
  return { known, unknown };
}

// Whether the shell in a parallel command runs a -c text. A value option reads the word after it (bash --rcfile -c: -c is the rc file), so the options are
// read as readShellOptions reads them. A shell read both ways (ksh -oc) runs its text only when every reading finds one; otherwise it may run its input as
// its script file.
function shellHasScriptOption(command) {
  const index = command.findIndex((word) => SHELL_NAMES.has(commandName(word)));
  const executable = commandName(command[index]);
  const spec = SHELL_OPTIONS.get(executable) ?? POSIX_SHELL_OPTIONS;
  return spec.readings.every((nextValue) => readShellOptions({ index, executable, xargs: false }, command, spec, nextValue, activeBudget ?? freshBudget()).scripted);
}

// parallel with the sources the guard reads (::: or :::+): each job is the command with one value of each source appended, or with the values substituted for
// the replacement strings. The command is the words before the first separator; the values are the words after it. A word of the command that a replacement
// string defines is replaced by the value, so its name is not read: refused. A plain word is read as it stands.
function parallelKnownLabel(words, command) {
  const head = command.find(isCommandWord);
  if (head === undefined || /[{}]/.test(head)) return INPUT_LABEL; // no command word, or a replacement string as the command: the values are the commands
  const { known, unknown } = replacementDefinitions(command);
  for (const word of command) {
    if (word.startsWith('-')) continue;
    if (EXPANDED_COMMAND.test(word) || composesName(word)) return INPUT_LABEL;
    if (unknown ? !BRACE_ONLY.test(word) : known.some((replace) => word.includes(replace))) return INPUT_LABEL;
  }
  // A shell with no -c runs its input as its script. A positional parameter of its text takes the words after it, so the values.
  if (command.some((word) => SHELL_NAMES.has(commandName(word)))) {
    if (!shellHasScriptOption(command)) return INPUT_LABEL;
    if (words.some((word) => POSITIONAL.test(word))) return INPUT_LABEL;
  }
  // A wrapper runs its values as a command: a value that names a wrapper or a shell, or that a shell expands, is the text or the command it runs. A replacement
  // in the command can put a value in the head too, after an option that takes a word of its own (-S host {}), so a value that names a shell or a wrapper refuses it.
  const values = words.slice(command.length).filter((word) => !isSeparator(word));
  if (command.some(runsText) && values.some((word) => runsText(word) || EXPANDED_VALUE.test(word))) return INPUT_LABEL;
  if (command.some((word) => /[{}]/.test(word)) && values.some(runsText)) return INPUT_LABEL;
  return null;
}

// parallel whose sources the guard does not read (::::, -a, --pipe, --arg-sep, or none at all): the input is appended to the command as arguments, or it is the
// command. So the first word must be the command: an option before it may take the input as its value (-a FILE gzip), and then the input is not known.
// A plain program (gzip, echo) that is not a replacement and runs no text gets the input as its arguments, and runs nothing else.
function parallelUnknownLabel(words) {
  const head = words[0];
  if (head === undefined || !isCommandWord(head)) return INPUT_LABEL; // the input is the command
  if (/[{}]/.test(head) || runsText(head) || EXPANDED_COMMAND.test(head) || composesName(head)) return INPUT_LABEL;
  return null;
}

// The label of a call of parallel. A word that holds git refuses the call (PARALLEL_LABEL), whichever word it is: the command, a value or an option. The
// environment (PARALLEL=, before parallel) and a profile (--profile, -J) set options the guard does not read: refused. A source the guard does not read makes
// the input unknown (parallelUnknownLabel).
function parallelLabel(tokens, from) {
  const words = tokens.slice(from);
  if (words.some((word) => word.includes(UNDECODED))) return UNDECODED_LABEL;
  if (words.some(holdsGit)) return PARALLEL_LABEL;
  if (tokens.slice(0, from - 1).some((word) => word.startsWith('PARALLEL=')) || words.some((word) => word.startsWith('--prof') || /^-[^-]*J/.test(word))) {
    return INPUT_LABEL;
  }
  const separator = words.findIndex(isSeparator);
  if (separator === -1 || words.some((word) => UNKNOWN_SOURCE.test(word))) return parallelUnknownLabel(words);
  return parallelKnownLabel(words, words.slice(0, separator));
}

// The label of a shell text read by a wrapper or a shell: the input decides it, an undecoded word cannot be read again, or it is read.
function textLabel(text, seen, inherited) {
  if (text.includes(OVERSIZED)) return OVERSIZED_LABEL;
  if (text.includes(INPUT_TEXT)) return INPUT_LABEL;
  if (text.includes(UNDECODED)) return UNDECODED_LABEL;
  return parsedDestructiveLabel(text, seen, inherited);
}

function shellLabel(tokens, inherited = new Map()) {
  const text = shellCommand(tokens);
  return text === null ? null : textLabel(text, undefined, inherited);
}

// The shell text a command runs: the text of its wrappers (eval, trap, env -S, a text option, watch) and the text of a shell's -c, joined with a
// newline; null when it runs no text.
function shellCommand(tokens) {
  return shellCommandInfo(tokens).text;
}

function shellCommandInfo(tokens) {
  // A command is read once per pass: movesDirectory and the loop of destructiveCommandTargets read the same words, and a second reading would charge
  // the same options to the text budget again (a long tail of -c runs out of texts on the second reading alone).
  const budget = activeBudget ?? freshBudget();
  let read = budget.read.get(tokens);
  if (read === undefined) {
    read = readShellCommand(tokens, budget);
    budget.read.set(tokens, read);
  }
  return read;
}

// The texts without a plain word that repeats the one right before it, as a long tail of -cc gives: running such a word once more changes nothing, and
// reading each of 130000 takes seconds. A directory word stays, since two runs move twice. One further on stays too: it can end a here-document.
const PLAIN_WORD_TEXT = /^[A-Za-z0-9_@%:,./-]+$/;
function withoutRepeatedWords(texts) {
  return texts.filter((text, i) => i === 0 || text !== texts[i - 1] || !PLAIN_WORD_TEXT.test(text) || DIRECTORY_WORDS.has(text));
}

function readShellCommand(tokens, budget) {
  const command = commandStart(tokens);
  if (!command) return { text: null, trap: false };
  const texts = command.text === undefined ? [] : [command.text];
  const trap = command.trap === true;
  // Each level of an eval or trap text is read again, so its length is charged: a long eval chain is refused, not read past the hook's time limit.
  if (command.text !== undefined) {
    budget.remaining -= command.text.length;
    if (budget.remaining < 0) return { text: OVERSIZED, trap };
  }
  if (SHELL_NAMES.has(command.executable)) {
    const spec = SHELL_OPTIONS.get(command.executable) ?? POSIX_SHELL_OPTIONS;
    const readings = spec.readings.map((nextValue) => readShellOptions(command, tokens, spec, nextValue, budget));
    for (const reading of readings) appendAll(texts, reading.texts);
    if (budget.remaining < 0) return { text: OVERSIZED, trap };
    // Under xargs a shell with no script in any reading runs the input: its script, or the files it names (xargs sh, xargs bash -x, xargs bash file).
    if (command.xargs && !readings.some((reading) => reading.scripted)) texts.push(INPUT_TEXT);
  }
  return { text: texts.length > 0 ? withoutRepeatedWords(texts).join('\n') : null, trap };
}

// The long options the verdict tests, per subcommand. git takes any unique prefix of a long option (reset --har, clean --f, branch --forc), so a
// word that abbreviates one of them is read as that option; the verdict tests the full name.
const RESET_LONGS = ['--hard'];
const CLEAN_LONGS = ['--force', '--dry-run', '--no-dry-run', '--exclude', '--no-force', '--no-interactive', '--no-quiet'];
const BRANCH_LONGS = ['--contains', '--delete', '--force', '--format', '--list', '--merged', '--no-contains', '--no-merged', '--points-at', '--set-upstream', '--set-upstream-to', '--show-current', '--sort'];
// The options of git branch that only list branches: with one of them git lists and overwrites nothing, -f or not.
const BRANCH_LIST_LONGS = ['--contains', '--list', '--merged', '--no-contains', '--no-merged', '--points-at', '--show-current'];

// Whether the options of git branch only list branches (-l, --list, --contains, --merged, --points-at, --show-current and the like).
function listsBranches(options) {
  return options.some((option) => BRANCH_LIST_LONGS.includes(option) || (/^-[^-]+$/.test(option) && option.split('u')[0].includes('l')));
}

// Whether the options of git branch set an upstream (-u, --set-upstream-to). Git sets the upstream and overwrites no branch, -f or not.
function setsUpstream(options) {
  return options.some((option) => option.startsWith('--set-upstream') || (/^-[^-]+$/.test(option) && option.includes('u')));
}

// The long option a word names, with the value it carries (--exclude=x): the full name of the option of longs that it abbreviates, or the word as written.
function fullLongOption(word, longs) {
  if (!word.startsWith('--')) return word;
  const eq = word.indexOf('=');
  const name = eq === -1 ? word : word.slice(0, eq);
  // The list makes an abbreviation unique only when git does too (each list holds every long option of its command that starts with the prefix
  // of a tested one, as git 2.47 lists them). An abbreviation the list leaves open is read as written, and git refuses it.
  const full = longs.filter((long) => long.startsWith(name)).length === 1 ? longOption(longs, name) : undefined;
  return full === undefined ? word : full + word.slice(name.length);
}

function optionsBeforeSeparator(args, valueOptions = [], longs = []) {
  const values = new Set(valueOptions);
  const options = [];
  for (let index = 0; index < args.length && args[index] !== '--'; index += 1) {
    const option = fullLongOption(args[index], longs);
    options.push(option);
    if (values.has(option)) index += 1;
  }
  return options;
}

function hasShortOption(options, target, valueOptions = []) {
  return options.some((option) => {
    if (!/^-[^-]+$/.test(option)) return false;
    for (const flag of option.slice(1)) {
      if (flag === target) return true;
      if (valueOptions.includes(flag)) break;
    }
    return false;
  });
}

function containsForceFlag(options, valueOptions = []) {
  return (
    options.includes('--force') || hasShortOption(options, 'f', valueOptions)
  );
}

// git's dry run is a boolean: -n and --dry-run set it, --no-dry-run clears it, and the last of them given decides.
function cleanDryRun(options) {
  let dryRun = false;
  for (const option of options) {
    if (option === '--no-dry-run') {
      dryRun = false;
    } else if (option === '--dry-run' || hasShortOption([option], 'n', ['e'])) {
      dryRun = true;
    }
  }
  return dryRun;
}

// The subcommands whose flags and pathspecs decide the verdict: an undecoded argument of one of them may be such a flag or pathspec.
const DESTRUCTIVE_SUBCOMMANDS = new Set(['reset', 'clean', 'branch', 'checkout', 'restore']);

// The value options of git commit, merge, pull, rebase and am: the word after one is its value, whatever it looks like (-m "--no-verify" is a message).
// A value letter in a short cluster takes the rest of the word, or the next word when the cluster ends there (-am "msg"). An attached letter (-u, -S)
// takes an attached value only, so it ends the cluster.
const COMMIT_VALUE_OPTIONS = new Set([
  '--message', '--file', '--author', '--date', '--template', '--cleanup', '--reuse-message', '--reedit-message', '--squash', '--fixup', '--trailer',
  '--pathspec-from-file',
]);
const MERGE_VALUE_OPTIONS = new Set(['--message', '--strategy', '--strategy-option', '--into-name', '--cleanup']);
const PULL_VALUE_OPTIONS = new Set([
  '--strategy', '--strategy-option', '--cleanup', '--depth', '--deepen', '--shallow-since', '--shallow-exclude', '--refmap', '--jobs', '--upload-pack',
  '--server-option', '--negotiation-tip',
]);
const REBASE_VALUE_OPTIONS = new Set(['--onto', '--exec', '--strategy', '--strategy-option', '--empty', '--whitespace']);
const AM_VALUE_OPTIONS = new Set(['--directory', '--exclude', '--include', '--whitespace', '--patch-format']);
// The hook bypasses (git commit, merge, pull, rebase and am without their hooks, a core.hooksPath setting) are checked only when OMC_GIT_GUARDRAILS=1 is set,
// and that is the only switch that blocks them: without it no hook label is computed, so the search for the first destructive label goes on to the later
// commands of the line (an unattended mode blocks those). Read once: the hook runs as one process per call.
const HOOK_CHECKS = process.env.OMC_GIT_GUARDRAILS === '1';
// The hook-bypass flag of a git command that has one, read from its options before --. flag is the short letter that bypasses the hooks: -n in commit and
// am; merge, pull and rebase read -n as --no-stat, so they have none. values are the value options, valueLetters the short letters that take a value, and
// attached the letters that take an attached value only. label is what the guard reports; undecodedLabel is the label of a word that does not decode.
function bypassSpec(command, flags, { flag = null, values, valueLetters, attached }) {
  return {
    command,
    flag,
    label: LABELS[command],
    undecodedLabel: `git ${command} with an ambiguous ANSI-C word to inspect`,
    advice: `Run the ${command} without ${flags}: the guard blocks skipping the hooks, not the ${command}.`,
    values: new Set(values),
    valueLetters,
    attached,
  };
}
const BYPASS_COMMANDS = [
  bypassSpec('commit', '--no-verify or -n', { flag: 'n', values: COMMIT_VALUE_OPTIONS, valueLetters: 'mFCct', attached: 'uS' }),
  bypassSpec('merge', '--no-verify', { values: MERGE_VALUE_OPTIONS, valueLetters: 'FmsX', attached: 'S' }),
  bypassSpec('pull', '--no-verify', { values: PULL_VALUE_OPTIONS, valueLetters: 'sXj', attached: 'S' }),
  bypassSpec('rebase', '--no-verify', { values: REBASE_VALUE_OPTIONS, valueLetters: 'sxXC', attached: 'S' }),
  bypassSpec('am', '-n or --no-verify', { flag: 'n', values: AM_VALUE_OPTIONS, valueLetters: 'pC', attached: 'S' }),
];
const BYPASS_BY_COMMAND = new Map(BYPASS_COMMANDS.map((spec) => [spec.command, spec]));
// The labels of a hook bypass. It discards no work, so it is never snapshotted.
const HOOK_LABELS = new Set([...BYPASS_COMMANDS.flatMap((spec) => [spec.label, spec.undecodedLabel]), LABELS.hookConfig]);

// A word of a hook-bypass command that holds an ANSI-C part which does not decode. The letters before that part are read: a flag letter read before it is
// the flag. A value option takes the rest of the word as its value (--message=$'...'), and so does a value letter or an attached letter (-m$'...', -u$'...'),
// so the word is not the flag (null). Otherwise the word cannot be read.
function undecodedBypassArg(arg, spec) {
  const prefix = arg.slice(0, arg.indexOf(UNDECODED));
  const equals = prefix.indexOf('=');
  if (prefix.startsWith('--') && equals !== -1 && spec.values.has(prefix.slice(0, equals))) return null;
  if (!/^-[^-]+$/.test(prefix)) return spec.undecodedLabel;
  for (let i = 1; i < prefix.length; i += 1) {
    const letter = prefix[i];
    if (letter === spec.flag) return spec.label;
    if (spec.valueLetters.includes(letter) || spec.attached.includes(letter)) return null;
  }
  return spec.undecodedLabel;
}

// The hook-bypass flag of a command among its options (before --): --no-verify, any unambiguous prefix of it from --no-v, or the flag letter, also in a
// short cluster before a value letter (-an, -nm). -mn is -m with the value n, not the flag. A value option takes the next word, so -m "--no-verify" is a
// message. Under xargs the input can add the flag, so any such command is refused.
function bypassLabel(args, xargs, spec) {
  if (!HOOK_CHECKS) return null;
  if (xargs) return spec.label;
  for (let index = 0; index < args.length && args[index] !== '--'; index += 1) {
    const arg = args[index];
    // A word that may be an option (it starts with a dash, or with a word whose escapes do not decode) is not known when it does not decode.
    if (arg.includes(UNDECODED) && (arg.startsWith('-') || arg.startsWith(UNDECODED))) {
      const label = undecodedBypassArg(arg, spec);
      if (label) return label;
      continue;
    }
    if (arg.length >= 6 && '--no-verify'.startsWith(arg)) return spec.label;
    if (spec.values.has(arg)) {
      index += 1;
      continue;
    }
    if (!/^-[^-]+$/.test(arg)) continue;
    for (let i = 1; i < arg.length; i += 1) {
      const letter = arg[i];
      if (letter === spec.flag) return spec.label;
      if (spec.valueLetters.includes(letter)) {
        if (i === arg.length - 1) index += 1;
        break;
      }
      if (spec.attached.includes(letter)) break;
    }
  }
  return null;
}

// The name of a setting: the text before its '=', or the whole text when it has none.
const settingName = (text) => (text.includes('=') ? text.slice(0, text.indexOf('=')) : text);
// The characters a shell may change in a name before git reads it: a $, a backtick, a brace (brace expansion), or an undecoded word.
const UNREADABLE_NAME_CHARS = new Set(['$', '`', '{', '}', UNDECODED]);
const HOOKS_PATH_NAME = 'core.hookspath';
// Whether a config name may be core.hooksPath (git reads a name without case). A name the guard reads in full is compared. A name a shell may change is
// suspect when its readable start may still be core.hooksPath (core.$X, $X); a name whose readable start already differs (alias.$N) is not.
function hooksPathName(name) {
  if (name === MAY_BE_SET) return false;
  const end = name.split('').findIndex((c) => UNREADABLE_NAME_CHARS.has(c));
  if (end === -1) return name.toLowerCase() === HOOKS_PATH_NAME;
  return HOOKS_PATH_NAME.startsWith(name.slice(0, end).toLowerCase());
}

// A -c, --config-env or GIT_CONFIG_* setting that names core.hooksPath skips the hooks of the command. It is refused whatever the subcommand is, since a
// hook runs for several of them. The names are read as written: a -c or --config-env setting, each GIT_CONFIG_KEY_n the text assigns, and each entry of
// GIT_CONFIG_PARAMETERS. A GIT_CONFIG_PARAMETERS value the guard cannot split is refused when it names core.hooksPath or holds a word that may change.
function hookConfigLabel(invocation, assigned) {
  if (!HOOK_CHECKS) return null;
  for (const { setting, env } of invocation.configs) {
    if (hooksPathName(settingName(setting ?? env))) return LABELS.hookConfig;
  }
  if (configKeys(assigned).some(([, keys]) => keys.some(hooksPathName))) return LABELS.hookConfig;
  for (const value of assigned.get('GIT_CONFIG_PARAMETERS') ?? []) {
    if (value === MAY_BE_SET) continue;
    const items = configParameterItems(value);
    if (items === null) {
      if (/hookspath/i.test(value) || /[$`]/.test(value) || value.includes(UNDECODED)) return LABELS.hookConfig;
    } else if (items.some((item) => hooksPathName(settingName(item)))) {
      return LABELS.hookConfig;
    }
  }
  return null;
}

// A simple command's words without its redirections: an operator word (>, 2>, &>) and its target, or an attached target (>/tmp/log). The
// shell text split of shellCommands keeps them as words, so the push arguments are read without them.
const REDIRECTION_WORD = /^(?:\d*|&)[<>]/;
const REDIRECTION_OPERATOR = /^(?:\d*|&)[<>]+&?$/;
function withoutRedirections(args) {
  const words = [];
  for (let i = 0; i < args.length; i += 1) {
    if (!REDIRECTION_WORD.test(args[i])) {
      words.push(args[i]);
      continue;
    }
    if (REDIRECTION_OPERATOR.test(args[i])) i += 1; // the target is the next word
  }
  return words;
}

// Whether a checkout or restore pathspec names the whole tree, so the command discards every dirty tracked file. Git reads the magic
// first: `:/` and `:(top)` anchor the pattern at the top. The rest is resolved the way git resolves it: `.` and empty segments drop out,
// and `..` cancels the segment before it. Nothing left names every path, and so does one segment made of stars and question marks with a
// star (`*`, `**`, `?*`, `*?`) or `[!/]*` or `[^/]*`. Under `:(glob)`, where a star stays inside one segment, a run of `**` and `*` segments that starts
// with `**` (`**/*`) names every path too; without glob magic `**/*` matches only the paths with a slash, so it passes. A `..` above the top
// is dropped as well: the directory the command runs in is not known here, so the rest is judged alone. Other magic words are ignored, so
// `:(glob)*`, which names only the top level, is refused too, a conservative extra refusal. An empty string names nothing here, so a word that a
// substitution leaves empty is never the whole tree.
const ONE_SEGMENT_EVERY_PATH = /^(?:\[[!^]\/\])?[*?]*\*[*?]*$/;
function namesWholeTree(pathspec) {
  if (pathspec === '') return false;
  let pattern = pathspec;
  let glob = false;
  if (pattern.startsWith(':(')) {
    const close = pattern.indexOf(')');
    if (close === -1) return false;
    glob = pattern.slice(2, close).split(',').includes('glob');
    pattern = pattern.slice(close + 1);
  } else if (pattern.startsWith(':')) {
    const magic = /^[!^/]*/.exec(pattern.slice(1))[0];
    pattern = pattern.slice(1 + magic.length);
    if (pattern.startsWith(':')) pattern = pattern.slice(1); // the colon that ends a short magic
  }
  const segments = [];
  for (const segment of pattern.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  if (segments.length === 0) return true;
  // Tested as one string: a slash inside brackets (`[!/]*`) is not a separator, so the split above cut that word in two. Joining the normalized
  // segments back gives the whole pattern as git reads it, `./[!/]*` included.
  if (ONE_SEGMENT_EVERY_PATH.test(segments.join('/'))) return true;
  return glob && segments[0] === '**' && segments.every((segment) => segment === '**' || segment === '*');
}

// Whether a pathspec carries exclude magic (`:!foo`, `:^foo`, `:/!foo`, `:(exclude)foo`): git takes those paths out of the others.
function excludesPath(pathspec) {
  if (pathspec.startsWith(':(')) {
    const close = pathspec.indexOf(')');
    return close !== -1 && pathspec.slice(2, close).split(',').includes('exclude');
  }
  if (pathspec.startsWith(':')) return /[!^]/.test(/^[!^/]*/.exec(pathspec.slice(1))[0]);
  return false;
}

// The labels dev does not know. The second detector (parsedDestructiveLabel) leaves them out of the line it reads when the first detector found
// only such labels: it reads the rest of the line, so git checkout -f . still gives the checkout label.
const NEW_LABELS = new Set([
  LABELS.checkoutForce,
  LABELS.switchForce,
  LABELS.pathspecFromFile,
  LABELS.stashRemove,
  LABELS.worktreeForce,
  LABELS.branchOverwrite,
]);
// The labels whose snapshot, if any, holds no copy of the work tree the line runs in. A line with only these may still discard that tree.
const NO_TREE_COPY_LABELS = new Set([LABELS.push, LABELS.forceDelete, LABELS.stashRemove, LABELS.worktreeForce, LABELS.branchOverwrite]);
// The labels that the current reading of the second detector passes over.
let skippedLabels = new Set();
function isSkipped(label) {
  return skippedLabels.has(label);
}

// topLevel: the tokens are one simple command of the command line itself, not a command that a wrapper or a shell text runs. Only such a push
// can be exempt under the team PR flow: its wrapper and directory were read by scripts/lib/pr-flow-guard.mjs, which refuses the rest.
function destructiveLabel(tokens, inherited = new Map(), topLevel = false) {
  const invocation = gitInvocation(variableProgramAsGit(tokens, inherited), inherited);
  if (!invocation) return null;
  if (invocation.label) return invocation.label;
  const configLabel = hookConfigLabel(invocation, inherited);
  if (configLabel) return configLabel;

  const { subcommand, args, xargs, plain } = invocation;
  // Under xargs a word of the input completes these subcommands into the destructive form, so the form is refused whatever the static words are.
  if (xargs && XARGS_LABELS.has(subcommand)) return XARGS_LABELS.get(subcommand);
  if (DESTRUCTIVE_SUBCOMMANDS.has(subcommand) && args.some((arg) => arg.includes(UNDECODED))) return UNDECODED_LABEL;

  if (subcommand === 'push') {
    // Under the team PR flow the worker's own branch is pushed by design; main has already refused every other push.
    if (activePrFlow && topLevel && plain && pushAllowed(withoutRedirections(args), activePrFlow)) return null;
    const options = optionsBeforeSeparator(args, [
      '--repo',
      '--push-option',
      '-o',
      '--receive-pack',
      '--exec',
      '--refmap',
    ]);
    return options.some((option) => option === '--dry-run' || option === '-n')
      ? null
      : LABELS.push;
  }

  const bypass = BYPASS_BY_COMMAND.get(subcommand);
  if (bypass) return bypassLabel(args, xargs, bypass);

  if (subcommand === 'reset') {
    const options = optionsBeforeSeparator(args, [], RESET_LONGS);
    return options.includes('--hard') ? LABELS.hardReset : null;
  }

  if (subcommand === 'clean') {
    const options = optionsBeforeSeparator(args, ['-e', '--exclude'], CLEAN_LONGS);
    const dryRun = cleanDryRun(options);
    const force = containsForceFlag(options, ['e']);
    return force && !dryRun ? LABELS.clean : null;
  }

  if (subcommand === 'branch') {
    const options = optionsBeforeSeparator(args, ['--format', '--sort'], BRANCH_LONGS);
    const deletes = options.some(
      (option) =>
        option === '--delete' ||
        (/^-[^-]+$/.test(option) && /[dD]/.test(option.slice(1))),
    );
    // A move or a copy overwrites only with -M or -C, or with force (-f, --force): git branch -m and -c, and --move and --copy alone, refuse nothing.
    // A listing (-l, --contains and the like) and an upstream (-u) overwrite nothing, with -f or without it.
    if (!isSkipped(LABELS.branchOverwrite) && !deletes && !listsBranches(options) && !setsUpstream(options) && options.some((option) => option === '--force' || (/^-[^-]+$/.test(option) && /[fMC]/.test(option.split('u')[0])))) {
      return LABELS.branchOverwrite;
    }
    return deletes &&
      (containsForceFlag(options) ||
        options.some(
          (option) => /^-[^-]+$/.test(option) && option.slice(1).includes('D'),
        ))
      ? LABELS.forceDelete
      : null;
  }

  if (subcommand === 'switch') {
    const options = optionsBeforeSeparator(args, ['-c', '-C', '--create', '--force-create', '--orphan', '--conflict'], [
      '--create',
      '--force-create',
      '--orphan',
      '--conflict',
      '--discard-changes',
      '--force',
      '--detach',
      '--track',
    ]);
    return !isSkipped(LABELS.switchForce) && (options.includes('--discard-changes') || containsForceFlag(options, ['c', 'C'])) ? LABELS.switchForce : null;
  }

  if (!isSkipped(LABELS.stashRemove) && subcommand === 'stash' && (args[0] === 'drop' || args[0] === 'clear')) return LABELS.stashRemove;
  if (!isSkipped(LABELS.worktreeForce) && subcommand === 'worktree' && args[0] === 'remove' && containsForceFlag(optionsBeforeSeparator(args.slice(1), [], ['--force']))) {
    return LABELS.worktreeForce;
  }

  if (subcommand === 'checkout' || subcommand === 'restore') {
    const separator = args.indexOf('--');
    const pathspecArgs = separator === -1 ? args : args.slice(separator + 1);
    const valueOptions =
      subcommand === 'checkout'
        ? new Set([
            '-b',
            '-B',
            '--branch',
            '--orphan',
            '--conflict',
            '--pathspec-from-file',
          ])
        : new Set(['-s', '--source', '--conflict', '--pathspec-from-file']);
    const pathspecs =
      separator === -1
        ? args.filter(
            (arg, index) =>
              !arg.startsWith('-') &&
              !(index > 0 && valueOptions.has(args[index - 1])),
          )
        : pathspecArgs;
    // An empty word is a substitution (or a quoted empty string) the guard cannot read: it names nothing, in checkout and restore alike.
    // After `--` exclude magic only takes paths out of the positive pathspecs (`-- src ':!src/gen'` narrows src). Without `--`, or when no
    // positive pathspec is named, git checks out every path but the excluded ones, so exclude magic is refused.
    const refused =
      separator === -1
        ? pathspecs.some((pathspec) => excludesPath(pathspec) || namesWholeTree(pathspec))
        : pathspecs.filter((pathspec) => !excludesPath(pathspec)).some(namesWholeTree) ||
          (pathspecs.every(excludesPath) && pathspecs.length > 0);
    if (refused) {
      return subcommand === 'checkout' ? LABELS.checkout : LABELS.restore;
    }
  }

  // The new labels come after the label dev gives the same checkout or restore (git checkout -f . is checkout .).
  if (!isSkipped(LABELS.checkoutForce) && subcommand === 'checkout' && containsForceFlag(optionsBeforeSeparator(args, ['-b', '-B', '--orphan', '--conflict'], ['--force', '--orphan', '--conflict']), ['b', 'B'])) {
    return LABELS.checkoutForce;
  }

  if (subcommand === 'checkout' || subcommand === 'restore') {
    const beforeSeparator = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
    if (!isSkipped(LABELS.pathspecFromFile) && beforeSeparator.some((arg) => arg.startsWith('--') && fullLongOption(arg.split('=')[0], ['--pathspec-from-file']) === '--pathspec-from-file')) {
      return LABELS.pathspecFromFile;
    }
  }

  return null;
}

function appendAll(target, source) {
  for (const item of source) target.push(item);
}

// The texts a shell runs that the splitter does not read: a here-string, or the text an echo or printf pipes to a shell (not here-document bodies).
function fedTexts(source, tokens) {
  const texts = [];
  for (const pipeline of pipelinesOf(source, tokens)) {
    // echo and printf also return their arguments on their own, and a printed newline ends the same command: a text that repeats is read once.
    const fed = [...new Set([...hereStringTexts(source, pipeline), ...pipedEchoTexts(source, pipeline)].map((text) => text.replace(/\n+$/, '')))];
    if (fed.length > 0 && pipelineShells(source, pipeline).length > 0) appendAll(texts, fed);
  }
  return texts;
}

// The splitter above stays the first detector. The shared parser (scripts/lib/shell-parse.mjs) is the second one and
// feeds the same destructiveLabel check. A command the splitter misses (a redirection glued to a word, a redirection
// before the command word, an ANSI-C word, a substitution after an apostrophe in an unquoted here-document body, a
// substitution in an arithmetic expansion or an array assignment) is still caught. The two verdicts only add up: a
// command blocked today stays blocked, except a substitution after a $( or a backtick that the splitter cannot close: shellCommands
// takes none from there, and the second detector decides them.
// The directory a destructive command acts on, and the arguments of its subcommand. The result is the list of { label, dir, gitArgs, targetUncertain }, one for each destructive command of the line in order (empty when there is none):
// dir is the directory git runs in (cwd when nothing moves it), gitArgs the arguments after the subcommand (the removal options of clean), and
// targetUncertain is true when dir may not be the directory git acts on: a nested shell text, a label the guard cannot read, or a directory
// that is an expansion or an empty word. The label is what the guard reports; the directory is what the snapshot of the worktree reads.
export function destructiveCommandTargets(command, cwd) {
  const previousBudget = activeBudget;
  activeBudget = commandBudget(command);
  // The targets found so far: a time or depth limit that ends the reading keeps them after its own label, which the message names first.
  const targets = [];
  try {
    const commands = shellCommands(command);
    const topLevel = commands.length;
    // The variables the command assigns: the environment its git commands read their aliases from. They are read from the parsed commands: the split above
    // reads a here-document body line as a command, and a body is data, not an assignment.
    const parsed = tokenizeBash(command);
    const assigned = assignedValues(parsedSubcommands(command, parsed.tokens, parsed.heredocs));
    // A config write counts wherever the splitter finds it, a here-document body included: git config writes the file that the later git commands read.
    if (writesConfigSource(commands)) assigned.set(CONFIG_WRITTEN, ['']);
    // A cd or pushd before the destructive command moves the directory of the commands after it. Parentheses and pipes run a command in a
    // subshell, which this reading does not follow: a cd in such a text makes the directory uncertain.
    const grouped = /[()|]/.test(command);
    let location = { dir: cwd, uncertain: false };
    let oversized = false;
    // fedOversized: an oversized text that a command line feeds to a shell (a fedTexts text, or a nested command of one). Its commands are unread.
    let fedOversized = false;
    // The commands fedTexts reads, and the commands nested in them: their targets never decide the second detector.
    const fedCommands = new Set();
    for (const text of fedTexts(command, parsed.tokens)) {
      activeBudget.remaining -= text.length;
      // A text an echo or printf writes past PRINTED_LIMIT (OVERSIZED) cannot be read: it is refused like an oversized command, not run as a script.
      if (activeBudget.remaining < 0 || text.includes(OVERSIZED)) {
        oversized = true;
        fedOversized = true;
      }
      else {
        const fed = shellCommands(text);
        for (const fedCommand of fed) fedCommands.add(fedCommand);
        appendAll(commands, fed);
      }
    }
    const fromFed = new Set();
    // The commands a trap action runs and the targets they give: a trap action only adds targets and refusals, so its targets never decide the
    // second detector or hide an oversized text.
    const trapCommands = new Set();
    const fromTrap = new Set();
    // The location each nested command runs in: the location of the command whose text holds it. null when that is unknown (a fed text), or when
    // the text moves the directory itself (a cd, pushd or similar): then the target stays uncertain. A text is read in a known directory only when its
    // shell is the command word itself (isDirectShell), the text is not an alias expansion, and no command before it on the line moves the directory.
    const origin = new Map();
    // Whether a top-level command up to this one moves the directory or sets a GIT_ variable, at any level (movesDirectory). A shell text after one of
    // them does not run in a directory the guard knows: its target is uncertain, as it is for a text with a cd of its own.
    let movedBefore = false;
    // Whether every top-level command before this one keeps the directory (closesScope): a word that is not in its list (source, eval, a function) may move it.
    let scopeKeeps = true;
    for (let index = 0; index < commands.length; index += 1) {
      const own = ownAssigned(commands[index], assigned);
      if (index < topLevel && movesDirectory(commands[index])) movedBefore = true;
      const runsAt = index < topLevel ? (movedBefore || !scopeKeeps ? null : location) : (origin.get(commands[index]) ?? null);
      const parentFed = fedCommands.has(commands[index]);
      const parentTrap = trapCommands.has(commands[index]);
      for (const tokens of expandGitAliases(commands[index], own)) {
        const nested = shellCommandInfo(tokens);
        const nestedCommand = nested.text;
        if (nestedCommand !== null) {
          if (nestedCommand.includes(OVERSIZED)) {
            oversized = true;
            if (parentFed) fedOversized = true;
          }
          else {
            const commandsToRun = shellCommands(nestedCommand);
            if (parentFed) for (const nestedFed of commandsToRun) fedCommands.add(nestedFed);
            if (parentTrap || nested.trap) for (const nestedTrap of commandsToRun) trapCommands.add(nestedTrap);
            const holder = tokens === commands[index] && isDirectShell(tokens) ? runsAt : null;
            const inner =
              holder === null || commandsToRun.some((inside) => {
                const moved = moveLocation(holder, inside, grouped);
                return moved.dir !== holder.dir || moved.uncertain;
              })
                ? null
                : holder;
            // A command of the text runs in the directory of the text only after commands that keep it: an eval, a function or a keyword before it does not.
            let keeps = true;
            for (const inside of commandsToRun) {
              origin.set(inside, keeps ? inner : null);
              keeps = keeps && closesScope(inside);
            }
            appendAll(commands, commandsToRun);
          }
        }
        // Only the words as written are a command of the command line: the command an alias expands to is not exempt under the team PR flow.
        const label = destructiveLabel(tokens, own, index < topLevel && tokens === commands[index]);
        // A hook-bypass label is decided by the second detector alone (parsedDestructiveLabel, the fallback below). The splitter may cut a commit
        // message at an apostrophe, so the search goes on: a destructive command later in the same line still blocks.
        if (label && !HOOK_LABELS.has(label)) {
          const runsIn = index < topLevel ? location : (origin.get(commands[index]) ?? null);
          const target =
            runsIn !== null
              ? destructiveTarget(label, tokens, runsIn)
              : { label, dir: location.dir, gitArgs: gitTarget(tokens)?.args ?? null, targetUncertain: true };
          targets.push(target);
          if (parentFed) fromFed.add(target);
          if (parentTrap) fromTrap.add(target);
          break;
        }
      }
      if (index < topLevel) {
        location = moveLocation(location, commands[index], grouped);
        scopeKeeps = scopeKeeps && closesScope(commands[index]);
      }
    }
    // The targets of the labels dev knows are the ones the second detector does not replace. An oversized text that a shell reads (fedOversized)
    // keeps its reason beside any target, since its commands are unread. Another oversized text keeps its reason only when no own target is known.
    // Only the targets of the command line's own commands decide: a target of a fedTexts command never stops the second detector.
    const ownKnown = targets.some((target) => !fromFed.has(target) && !fromTrap.has(target) && !NEW_LABELS.has(target.label));
    if (oversized && (fedOversized || !ownKnown)) return [...targets, { label: OVERSIZED_LABEL, dir: location.dir, gitArgs: null, targetUncertain: true }];
    // The second detector reads the command line as text and gives one target, the first label it finds that is not skipped. Labels of trap targets
    // already found are skipped, so the action is not added twice and the reading goes on to an unseen label of the command line.
    const addParsedTarget = (skipped) => {
      activeBudget = freshBudget();
      const previousSkip = skippedLabels;
      // A clean of a trap action is not skipped: a clean the command line runs itself (`>/dev/null git clean -fdx`) has its own arguments, so it is a target too.
      // Such a clean of a trap action can then be counted twice (once from the trap, once from the command line); that is harmless, since both targets carry the same label.
      const trapLabels = targets.filter((target) => fromTrap.has(target) && target.label !== LABELS.clean).map((target) => target.label);
      skippedLabels = new Set([...skipped, ...trapLabels]);
      let label;
      try {
        label = parsedDestructiveLabel(command, new Set(), assigned, true);
      } finally {
        skippedLabels = previousSkip;
      }
      if (label) targets.push({ label, dir: cwd, gitArgs: null, targetUncertain: true });
      return label !== null;
    };
    // It runs when the splitter found no target of a label dev knows. With targets of new labels it reads the line without those labels, but a target
    // of a trap action alone does not hide a label the command line itself uses.
    if (!ownKnown) addParsedTarget(targets.some((target) => !fromTrap.has(target)) ? NEW_LABELS : new Set());
    // A push or a branch deletion must not hide a command that discards the work tree: `git push; git reset --hard>/dev/null`. The line is read again
    // without the labels found so far, until a target copies the tree or nothing is left. Each reading finds a new label, so the loop ends.
    while (targets.length > 0 && targets.every((target) => NO_TREE_COPY_LABELS.has(target.label))) {
      if (!addParsedTarget(new Set(targets.map((target) => target.label)))) break;
    }
    return targets;
  } catch (error) {
    if (!(error instanceof RangeError && [TOO_DEEP_LABEL, TOO_SLOW_LABEL].includes(error.message))) throw error;
    return [{ label: error.message, dir: cwd, gitArgs: null, targetUncertain: true }, ...targets];
  } finally {
    activeBudget = previousBudget;
  }
}

// A path that is read as written: no expansion, no home, no glob, not empty, and not an option of cd (cd -P, cd -).
const LITERAL_PATH = /^[^-$`~*?[{][^$`~*?[{]*$/;

// A variable that points git at another repository or work tree. Set before git, or exported, it changes the repository the push or merge targets.
const GIT_LOCATION_ENV = /^GIT_(DIR|WORK_TREE)=/;

// A location variable set before the command word (GIT_DIR=... cmd, env GIT_DIR=... cmd) makes the command read another repository: git and gh alike.
function setsGitLocation(tokens, command) {
  return tokens.slice(0, command.index).some((word) => GIT_LOCATION_ENV.test(word));
}

function gitTarget(tokens) {
  const invocation = gitInvocation(tokens);
  return invocation && invocation.subcommand !== undefined ? invocation : null;
}

// The labels that discard or rewrite the work tree: a --work-tree or core.worktree option moves the tree they act on.
const WORK_TREE_LABELS = new Set([
  LABELS.hardReset,
  LABELS.clean,
  LABELS.checkout,
  LABELS.restore,
  LABELS.checkoutForce,
  LABELS.switchForce,
  LABELS.pathspecFromFile,
]);

// The indexes of the words before the subcommand that hold the directory or the worktree git acts on: the value of -C, --git-dir or --work-tree
// (also when the option and its value are joined by =), and the value of -c core.worktree=...
function locationWordIndexes(tokens, end) {
  const found = [];
  for (let at = 0; at < end; at += 1) {
    const word = tokens[at];
    if (word === '-C' || word === '--git-dir' || word === '--work-tree') found.push(at + 1);
    else if (/^(--git-dir|--work-tree)=/.test(word)) found.push(at);
    else if (word === '-c' && /^core\.worktree=/.test(tokens[at + 1] ?? '')) found.push(at + 1);
  }
  return found;
}

function destructiveTarget(label, tokens, location) {
  const command = commandStart(tokens);
  // An omc command has no git -C: it runs in the directory of the shell, which the guard tracks. Only an xargs input can make that uncertain.
  if (command?.executable === 'omc') return { label, dir: location.dir, gitArgs: null, targetUncertain: location.uncertain || command.xargs === true };
  const invocation = gitTarget(tokens);
  if (invocation === null) return { label, dir: location.dir, gitArgs: null, targetUncertain: true };
  let dir = location.dir;
  // Under xargs the input can add words to the command (its arguments, a clean option): the arguments read here may not be the ones that run.
  let uncertain = location.uncertain || invocation.xargs === true || invocation.gitDir === true;
  // A push and a branch deletion read the repository, not the work tree, so --work-tree leaves their target certain (see gitInvocation).
  if (invocation.workTree === true && WORK_TREE_LABELS.has(label)) uncertain = true;
  if (setsGitLocation(tokens, command)) uncertain = true;
  // A substitution in the value of -C, --git-dir, --work-tree or core.worktree (before the subcommand) makes the directory unknown; in another word before it (-c user.name, sudo -u) it does not.
  if (locationWordIndexes(tokens, invocation.index).some((at) => substitutedWords.get(tokens)?.has(at))) uncertain = true;
  // A branch name that holds a substitution (git branch -f "ma$(x)") is not the literal word the splitter keeps: the branch it names is uncertain.
  if (label === LABELS.branchOverwrite) {
    const name = overwrittenBranchIndex(invocation.args);
    if (name !== -1 && substitutedWords.get(tokens)?.has(invocation.index + 1 + name)) uncertain = true;
  }
  for (const value of invocation.chdirs) {
    const next = literalDirectory(value, dir);
    if (next === null) uncertain = true;
    else dir = next;
  }
  return { label, dir, gitArgs: invocation.args, targetUncertain: uncertain };
}

// The directory after a top-level command: cd and pushd move it to their literal path, and anything else that moves it (popd, a cd
// without a literal path) leaves it unknown.
function moveLocation(location, tokens, grouped) {
  // A variable that points git elsewhere (export GIT_DIR=..., or GIT_DIR=... on its own) changes the repository of the commands after it.
  if (tokens.some((word) => GIT_LOCATION_ENV.test(word))) return { dir: location.dir, uncertain: true };
  // A cd, pushd or popd after another word (a loop, an if, a brace group, a command wrapper) is not read: the directory after it is unknown.
  if (tokens.slice(1).some((word) => DIRECTORY_WORDS.has(word))) return { dir: location.dir, uncertain: true };
  if (tokens[0] === 'cd' || tokens[0] === 'pushd') {
    // In a pipeline or a subshell (grouped) the move reaches only that part of the command.
    const dir = grouped || tokens[1] === undefined ? null : literalDirectory(tokens[1], location.dir);
    if (dir === null) return { dir: location.dir, uncertain: true };
    return { dir, uncertain: location.uncertain };
  }
  if (tokens[0] === 'popd') return { dir: location.dir, uncertain: true };
  return location;
}

// Every label the command carries, not only the first one. The delivery check (scripts/delivery-check-hook.mjs) uses it to find a push
// or a merge in a chain such as `npm test && git push`. It never blocks anything: the guard above keeps its own verdict.
export const MERGE_LABEL = 'gh pr merge';

// gh options that take the repository as the next word (or with =): -R and --repo.
const GH_VALUE_OPTIONS = new Set(['-R', '--repo']);

// The action of `gh pr` behind the wrappers (env, sudo, time, command), with gh's options (-R o/r, --repo=o/r) before pr and between pr and the
// action: merge for `gh pr merge`, checkout for `gh pr checkout`. Null when the command is not gh pr.
function ghPrAction(tokens) {
  const command = commandStart(tokens);
  if (!command || (command.executable !== 'gh' && command.executable !== 'gh.exe')) return null;
  const skipOptions = (from) => {
    let index = from;
    while (index < tokens.length && tokens[index].startsWith('-')) index += GH_VALUE_OPTIONS.has(tokens[index]) ? 2 : 1;
    return index;
  };
  const pr = skipOptions(command.index + 1);
  return tokens[pr] === 'pr' ? (tokens[skipOptions(pr + 1)] ?? null) : null;
}

// The group of gh (pr, issue, api, ...): the first word after gh and its options. Null when the command is not gh.
function ghGroup(tokens) {
  const command = commandStart(tokens);
  if (!command || (command.executable !== 'gh' && command.executable !== 'gh.exe')) return null;
  let index = command.index + 1;
  while (index < tokens.length && tokens[index].startsWith('-')) index += GH_VALUE_OPTIONS.has(tokens[index]) ? 2 : 1;
  return tokens[index] ?? null;
}

function isGhPrMerge(tokens) {
  return ghPrAction(tokens) === 'merge';
}

// The git subcommands that move HEAD. checkout and reset that name paths do not: a `--` before them, or two operands for reset (reset HEAD file).
// update-ref and fast-import write refs; symbolic-ref moves HEAD when it sets or deletes a ref, and only reads it with one name (symbolic-ref --short HEAD);
// fetch moves the branch HEAD names only with --update-head-ok.
const HEAD_MOVES = new Set(['commit', 'merge', 'rebase', 'cherry-pick', 'revert', 'am', 'pull', 'reset', 'checkout', 'switch', 'update-ref', 'fast-import', 'symbolic-ref']);
// The fetch words that move the branch HEAD names: --update-head-ok (-u), its long form and any prefix git reads it by (--update-head, from --update-h on),
// and -u in a cluster of short options (-fu). --no-update-head-ok does not.
function fetchMovesHead(word) {
  return /^-[^-]*u/.test(word) || (word.startsWith('--update-h') && '--update-head-ok'.startsWith(word));
}

function movesHead(tokens) {
  if (ghPrAction(tokens) === 'checkout') return true;
  const command = commandStart(tokens);
  if (command?.executable !== 'git') return false;
  const invocation = gitInvocation(tokens);
  if (!invocation || invocation.label) return false;
  const { subcommand, args } = invocation;
  if (subcommand === 'fetch') return args.some(fetchMovesHead);
  if (!HEAD_MOVES.has(subcommand)) return false;
  if ((subcommand === 'checkout' || subcommand === 'reset') && args.includes('--')) return false;
  if (subcommand === 'symbolic-ref') return args.includes('-d') || args.includes('--delete') || args.filter((word) => !word.startsWith('-')).length >= 2;
  return !(subcommand === 'reset' && args.filter((word) => !word.startsWith('-')).length >= 2);
}

export function commandLabels(command) {
  const labels = [];
  const add = (label) => {
    if (label && !labels.includes(label)) labels.push(label);
  };
  const previousBudget = activeBudget;
  activeBudget = commandBudget(command);
  try {
    const commands = shellCommands(command);
    for (let index = 0; index < commands.length; index += 1) {
      const tokens = commands[index];
      const nestedCommand = shellCommand(tokens);
      if (nestedCommand !== null) {
        if (nestedCommand.includes(OVERSIZED)) add(OVERSIZED_LABEL);
        else appendAll(commands, shellCommands(nestedCommand));
      }
      add(destructiveLabel(tokens));
      if (isGhPrMerge(tokens)) add(MERGE_LABEL);
    }
    activeBudget = freshBudget();
    const previousSkipLabels = skippedLabels;
    skippedLabels = new Set(labels);
    try {
      add(parsedDestructiveLabel(command));
    } finally {
      skippedLabels = previousSkipLabels;
    }
    return labels;
  } finally {
    activeBudget = previousBudget;
  }
}

// The words that move the directory of a shell.
const DIRECTORY_WORDS = new Set(['cd', 'pushd', 'popd']);

// The commands that leave the directory of the shell where they find it: a program or a shell runs in a child process. Any other command word (eval,
// source, a function, a keyword, a wrapper, an assignment) may move the directory, so the directory after it is not known.
const KEEPS_DIRECTORY = new Set(['echo', 'printf', 'true', 'test', 'pwd', 'date', 'sleep', 'ls', 'cat', 'grep', 'wc', 'head', 'tail', 'sort', 'mkdir', 'touch', 'git', 'npm', 'npx', 'node', 'python', 'python3', 'pytest', 'make', 'bash', 'sh']);
// The shell words that print: a line that defines one of them as a function (PRINTER_DEFINITION) runs its function instead, which may change the directory.
const PRINTER_WORDS = new Set(['echo', 'printf']);

// Whether a command of a command line leaves the directory where it finds it: a command of KEEPS_DIRECTORY, or a cd or pushd to one literal path.
function closesScope(words) {
  const word = words[0];
  if (DIRECTORY_WORDS.has(word)) return word !== 'popd' && words.length === 2 && literalDirectory(words[1], '/') !== null;
  return KEEPS_DIRECTORY.has(word) && !(PRINTER_WORDS.has(word) && activeBudget?.printers === true);
}

// Whether a command moves the directory or sets a GIT_DIR or GIT_WORK_TREE variable, at any level: a cd, pushd or popd word, or the same in a shell
// text that the command runs. An oversized text may do so, so it counts as moving.
function movesDirectory(words) {
  if (words.some((word) => DIRECTORY_WORDS.has(word) || GIT_LOCATION_ENV.test(word))) return true;
  const nested = shellCommand(words);
  if (nested === null) return false;
  return nested.includes(OVERSIZED) || shellCommands(nested).some(movesDirectory);
}

// Whether the command word of a command is the shell itself, the first word with no assignment, keyword, wrapper (env, sudo, command) or xargs before
// it. A shell behind one of them may run in another directory or environment than the one the command line sets.
function isDirectShell(tokens) {
  const command = commandStart(tokens);
  return command !== null && command.index === 0 && SHELL_NAMES.has(command.executable) && command.xargs !== true;
}

// The directory a word names as the shell reads it: a literal path, or ~ and ~/ with the home directory. Null for an expansion, a glob, an option
// or an empty word.
function literalDirectory(value, base) {
  if (value === '~' || value.startsWith('~/')) return resolve(homedir(), value.slice(2));
  return LITERAL_PATH.test(value) ? resolve(base, value) : null;
}

// Operators that join the command before them to the command after them in a pipeline.
const PIPE_OPERATORS = new Set(['|', '|&']);
// The words that may stand before the command word of a simple command: the reserved words of the shell and the wrappers that run a command.
const DELIVERY_WRAPPERS = new Set([...RESERVED_BEFORE_COMMAND, 'command', 'builtin', 'exec', 'env']);

// The simple commands of a text on its own level, in source order: { words, before }, where before is the directory the shell is in when the command
// runs ({ dir, uncertain }, as the commands before it leave it). A subshell ( ... ) keeps the directory it starts in: its cd moves only the commands
// inside it, and the commands after its ) read the directory from before the (. Substitutions, here-document bodies and comments are not commands of
// this level. Null when the parser cannot read the text.
function topLevelSegments(command, cwd) {
  const parsed = tokenizeBash(command);
  if (parsed.errors.some((e) => e.kind === 'too-deep' || e.kind === 'ambiguous') || hasUnterminatedHeredoc(parsed.tokens, parsed.heredocs)) return null;
  // The items of this level: { type: 'command', words, piped, unknownCommand }, and { type: 'open' } and { type: 'close' } around a subshell.
  const items = [];
  let words = null;
  let matchWords = null;
  let wordTokens = null;
  let target = false;
  let pipeBefore = false;
  // Whether the command being read starts after a | or a ( (a case pattern when its word is esac), and the operator before the last word.
  let pattern = false;
  let afterOp = null;
  // Ends the command being read at an operator (or at the end of the text). A command after a pipe, or before one, is piped. A newline after a pipe
  // does not end the pipeline: bash reads the command after it as the next stage of the pipeline.
  const endCommand = (op) => {
    const pipe = PIPE_OPERATORS.has(op);
    if (words) {
      items.push({ type: 'command', words, matchWords, piped: pipeBefore || pipe, unknownCommand: commandWordIsSubstituted(wordTokens, words), pattern });
      words = null;
      matchWords = null;
      wordTokens = null;
      pipeBefore = pipe;
    } else if (op !== '(' && !(op === '\n' && pipeBefore)) {
      pipeBefore = pipe;
    }
  };
  for (let index = 0; index < parsed.tokens.length; index += 1) {
    const token = parsed.tokens[index];
    if (token.type === 'word') {
      // {name}>file has no command word: the redirection that follows it starts at the end of the word (see parsedSubcommands).
      const next = parsed.tokens[index + 1];
      const descriptor = next?.type === 'redir' && next.start === token.end && isDescriptorName(token);
      if (!target && !descriptor) {
        if (words === null) pattern = afterOp === '|' || afterOp === '(';
        (words ??= []).push(decodedWordValue(token, command));
        (matchWords ??= []).push(decodedWordValue(withoutSubstitutions(token, command), command));
        (wordTokens ??= []).push(token);
      }
      target = false;
      afterOp = null;
    } else if (token.type === 'redir') {
      // A here-document delimiter is kept by the lexer in token.target, not as a word of its own (see parsedSubcommands).
      target = token.value !== '<<' && token.value !== '<<-';
    } else if (token.type === 'op') {
      endCommand(token.value);
      if (token.value !== '\n') afterOp = token.value;
      if (token.value === '(') items.push({ type: 'open' });
      else if (token.value === ')') items.push({ type: 'close' });
      target = false;
    }
  }
  endCommand('');

  const segments = [];
  const saved = [];
  let location = { dir: cwd, uncertain: false };
  // The compound commands (brace groups, conditionals, case, loops) open at this point, innermost last (updateCompounds). A cd inside one may not run,
  // or runs in a subshell of a pipeline.
  const compound = [];
  for (const item of items) {
    if (item.type === 'open') saved.push(location);
    else if (item.type === 'close') {
      if (saved.length > 0) location = saved.pop();
    } else {
      segments.push({ words: item.words, matchWords: item.matchWords, before: location });
      // A command whose command word holds a substitution runs what it expands to: the directory after it is not read.
      location = item.unknownCommand ? { dir: location.dir, uncertain: true } : moveDeliveryLocation(location, item.words, item.piped || compound.length > 0);
      updateCompounds(compound, item.words, item.pattern);
    }
  }
  return segments;
}

// The directory after a command of topLevelSegments. cd and pushd move it to their literal path. A popd, a cd without a literal path, a cd in a
// pipeline, a directory word after a reserved word or a wrapper (a loop, an if, a brace group, command cd) and a variable that points git elsewhere
// leave the directory unknown. A directory word that is only an argument (git commit -m cd) is not a move.
function moveDeliveryLocation(location, tokens, piped) {
  if (tokens.some((word) => GIT_LOCATION_ENV.test(word))) return { dir: location.dir, uncertain: true };
  // The prefix assignments (A=1 cd sub) run before the command and leave it as it is: they are skipped, and a wrapper after them is read as one.
  let at = 0;
  while (at < tokens.length && isAssignment(tokens[at])) at += 1;
  const prefixed = at;
  while (at < tokens.length && DELIVERY_WRAPPERS.has(tokens[at])) at += 1;
  const wrapped = at > prefixed;
  const word = tokens[at];
  if (!DIRECTORY_WORDS.has(word)) {
    return wrapped && tokens.some((w) => DIRECTORY_WORDS.has(w)) ? { dir: location.dir, uncertain: true } : location;
  }
  if (word === 'popd' || piped || wrapped || tokens.slice(at + 1).some((w) => DIRECTORY_WORDS.has(w))) return { dir: location.dir, uncertain: true };
  const dir = tokens[at + 1] === undefined ? null : literalDirectory(tokens[at + 1], location.dir);
  if (dir === null) return { dir: location.dir, uncertain: true };
  return { dir, uncertain: location.uncertain };
}

// The words of a segment of topLevelSegments and the words of a simple command of shellCommands, the splitter's words without their redirections (2>&1
// is a word there, not in the parser). The segment's words drop the substitutions the way the splitter does, so a word matches only when the rest of it is equal;
// the order of the segments (the cursor in deliveryTargets) places the command among equal ones.
function sameWords(segment, b) {
  const right = withoutRedirections(b);
  return segment.matchWords.length === right.length && segment.matchWords.every((word, i) => word === right[i]);
}

// The substitutions and arithmetic expansions that shellCommands drops from a word (quoted ones included, and the ones inside a ${...} expansion), which
// the splitter keeps only as the rest of the word.
const SUBSTITUTION_KINDS = new Set(['cmdsub', 'backtick', 'arith']);
// The source ranges [start, end) of the substitutions in parts, at any depth of double quotes and of ${...} expansions.
function substitutionRanges(parts, out = []) {
  for (const part of parts) {
    if (SUBSTITUTION_KINDS.has(part.kind)) out.push([part.start, part.end]);
    else if (part.kind === 'double' || part.kind === 'param') substitutionRanges(part.parts ?? [], out);
  }
  return out;
}
// The text of source from start to end with the ranges cut out.
function cutText(source, start, end, ranges) {
  let out = '';
  let at = start;
  for (const [from, to] of ranges) {
    out += source.slice(at, from);
    at = to;
  }
  return out + source.slice(at, end);
}
// The word as the splitter reads it: its substitutions dropped, and a ${...} that holds one kept as its text with the substitution cut out.
function withoutSubstitutions(word, source) {
  const keep = (parts) =>
    parts.flatMap((part) => {
      if (SUBSTITUTION_KINDS.has(part.kind)) return [];
      if (part.kind === 'double') return [{ ...part, parts: keep(part.parts) }];
      if (part.kind === 'param' && part.parts) {
        const ranges = substitutionRanges(part.parts);
        if (ranges.length > 0) return [{ kind: 'lit', text: cutText(source, part.start, part.end, ranges), start: part.start, end: part.end }];
      }
      return [part];
    });
  return { ...word, parts: keep(word.parts) };
}
// True when the command word of a command (its first word that is not an assignment) holds a substitution: bash runs what it expands to, so the
// directory after the command is not read (topLevelSegments). A program path (isProgramPath) is not that case.
function commandWordIsSubstituted(tokens, words) {
  const at = words.findIndex((word) => !isAssignment(word));
  if (at === -1 || substitutionRanges(tokens[at].parts).length === 0) return false;
  return !isProgramPath(tokens[at].parts);
}
// The parts of a command word that name a program path: quoted parts and literal text only, and a / in the literal text. Quotes stop an expansion from
// splitting into more words, and a word with a / is never a builtin (cd, pushd, popd), so bash runs a program that changes no directory of the shell.
// An unquoted substitution is not a program path: its expansion may split into the words of a cd. Neither is a brace in unquoted text (`{cd,/other}`) or
// "$@" and "${a[@]}" in double quotes: bash splits each of them into several words.
function isProgramPath(parts) {
  const plain = !splitsWords(parts) && parts.every((part) => (part.kind === 'lit' ? !part.text.includes('{') : part.kind === 'double' && !splitsWords(part.parts)));
  return plain && hasLiteralSlash(parts);
}
// True when parts hold $@ or a ${...} with @ in it (${@}, ${@:1}, ${x:-$@}, ${a[@]}): bash expands each element to a word of its own. A literal part holds
// the text as written, so a backslash-newline continuation between a $ and an @ is removed first, as bash removes it.
function splitsWords(parts) {
  return parts.some((part) => {
    if (part.kind === 'lit') return /\$(?:@|\{[^}]*@)/.test(part.text.replace(/\\\n/g, ''));
    if (part.kind !== 'param') return false;
    const text = part.text.replace(/\\\n/g, '');
    return text === '$@' || (text.startsWith('${') && text.includes('@'));
  });
}
// True when the literal text of parts, also inside double quotes, holds a /.
function hasLiteralSlash(parts) {
  return parts.some((part) => (part.kind === 'lit' ? part.text.includes('/') : part.kind === 'double' && hasLiteralSlash(part.parts)));
}

// The substitutions that are word parts themselves: in the word, or inside its double quotes, and not inside another substitution or expansion.
function directSubstitutions(parts, out = []) {
  for (const part of parts) {
    if (part.kind === 'cmdsub') out.push(part);
    else if (part.kind === 'double') directSubstitutions(part.parts, out);
  }
  return out;
}

// The compound commands that open with their first word and close with their own: a brace group, a conditional, a case and the loops. The words that
// continue a compound command (then, do, else, ! and time) stand before its head word.
const COMPOUND_CLOSER_OF = new Map([
  ['{', '}'],
  ['if', 'fi'],
  ['case', 'esac'],
  ['while', 'done'],
  ['until', 'done'],
  ['for', 'done'],
  ['select', 'done'],
]);
const COMPOUND_CONTINUATIONS = new Set(['!', 'then', 'do', 'else', 'elif', 'time']);

// Updates the stack of open compound commands (their opening words, innermost last) after a command with these words. A command that opens one is
// pushed. The closer of the innermost open one pops it, also when it ends at a ) (`(for ...; done)` closes the loop before the subshell's )). Inside a
// case only esac closes it: `done) ...` there is a pattern, not a closer, and so is an esac that starts after a | or a ( (`x|esac)`, `(esac)`). A command
// that is not popped leaves the directory uncertain, so a wrong open is refused, never read as certain.
function updateCompounds(open, words, pattern) {
  let at = 0;
  while (at < words.length && COMPOUND_CONTINUATIONS.has(words[at])) at += 1;
  const word = words[at];
  if (COMPOUND_CLOSER_OF.has(word)) open.push(word);
  else if (open.length > 0 && word === COMPOUND_CLOSER_OF.get(open[open.length - 1]) && !(pattern && word === 'esac')) open.pop();
}

// A command under a wrapper that changes the directory before it runs (env -C DIR, env --chdir=DIR): the directory of its push or merge is not read.
function chdirWrapped(tokens) {
  const command = commandStart(tokens);
  return command !== null && tokens.slice(0, command.index).some((word) => /^-[^-]*C/.test(word) || word.startsWith('--chdir'));
}

// The $( and backtick forms of a substitution, in a word of the command line or in the text of a word.
const SUBSTITUTED_TEXT = /\$\(|`/;
// A parameter expansion as substitutedStage reads a word: the text as written (wordValue keeps it), a $ that does not open a substitution ($x, ${x}, $1).
// A $ in single quotes matches too: that refusal is an unread target, never a claim that the word runs.
const PARAMETER_TEXT = /\$(?!\()/;
// A whole $( ) substitution of echo with at most one plain word, or of printf with one: the guard reads its result, the word (or '' for echo alone).
const READABLE_SUBSTITUTION = /^\$\((?:\s*echo(?:\s+([A-Za-z0-9_][\w./-]*))?|\s*printf\s+([A-Za-z0-9_][\w./-]*))?\s*\)$/;
// The result of a substitution the guard reads (READABLE_SUBSTITUTION), or null for any other text: it may run several commands or give a result not known.
function substitutionResult(text) {
  const match = READABLE_SUBSTITUTION.exec(text);
  return match === null ? null : (match[1] ?? match[2] ?? '');
}
// The last segment of a program word (after the last / or \) ends in a variable, or in git or gh: only such a program makes its push or merge a hit.
const PROGRAM_NAME_END = /(git|gh)(\.exe)?$/i;
// The push or merge that stands in the subcommand position of a call whose program holds a parameter ($P/git push, "$P/git" --no-pager push,
// $g -C dir push, $g -c k=v merge x, $P pr merge, "$P/gh" pr $(echo merge) 7). A program that ends in git is read as git: its subcommand is the word after
// the global options of git, as gitInvocation reads them. A program that ends in gh is read as gh: its action is the word after pr (ghPrAction). A variable
// program may be either, so the words after it are read both ways: as the words of a git call (gitInvocation, the same option list) and as the words of a
// gh call (ghPrAction). A substitution of echo that names merge is read as merge. Null for any other word (find "$DIR" -name push, "$PY" x.py merge,
// "$PY" -m pytest push) and for a program that is neither a variable nor ends in git or gh.
function programParameterHit(words, command) {
  const name = words[command.index].split(/[\\/]/).pop();
  if (!PARAMETER_TEXT.test(name) && !PROGRAM_NAME_END.test(name)) return null;
  if (command.executable === 'gh' || command.executable === 'gh.exe') return ghPrAction(words) === 'merge' ? 'merge' : null;
  if (command.executable === 'git') {
    const invocation = gitInvocation(words);
    const subcommand = invocation && !invocation.label ? invocation.subcommand : null;
    return subcommand === 'push' || subcommand === 'merge' ? subcommand : null;
  }
  const rest = words.slice(command.index + 1);
  const invocation = gitInvocation(['git', ...rest]);
  const subcommand = invocation && !invocation.label ? invocation.subcommand : null;
  if (subcommand === 'push' || subcommand === 'merge') return subcommand;
  const action = ghPrAction(['gh', ...rest]);
  return action === 'merge' || (action !== null && SUBSTITUTED_TEXT.test(action) && /\bmerge\b/.test(action)) ? 'merge' : null;
}
// True when words name a push argument: a separate word equal to push, also after an option (`git --no-pager push`, `git -p push`). The guard does not know
// which options take a value, so `--event push` and `--grep push` count too: the refusal is an unread target, not a claim that they push. `src/push.test.ts`
// and `--no-push` are other words and do not count.
function namesPushArgument(words) {
  return words.includes('push');
}
// The push or merge that a command runs through a substitution in its command word, its git subcommand or its gh pr action. bash runs what the
// substitution expands to, and the splitter reads the substitution as nothing (topLevelSegments), so the first reading finds no push there. This
// reading names the push: a push argument after a command word that holds a substitution, or a git subcommand that holds one and whose text or words name
// a push. `git $(echo) status` names no push and passes, and so does `git "$(echo fetch)" origin main`.
function substitutedStage(words) {
  const at = skipPrefix(words, 0);
  if (at >= words.length) return null;
  // A parameter in the program of a call (the command word after its wrappers, or a command that find -exec runs): what runs is unread. A push or merge
  // in its subcommand position is a hit (programParameterHit); any other call goes on to the subcommand rules below.
  // The copies of the -exec commands are over the scan budget: what they run is not read, so the call is refused as an unread push.
  const runs = execCommands(words);
  if (runs === null) return 'push';
  for (const run of [words, ...runs]) {
    const hit = parameterProgramHit(run);
    if (hit !== null) return hit;
  }
  if (SUBSTITUTED_TEXT.test(words[at])) return namesPushArgument(words.slice(at)) ? 'push' : null;
  const invocation = gitInvocation(words);
  // A parameter in the git subcommand: the call is unread whatever the variable holds (git $sub status), so it is refused.
  if (invocation && !invocation.label && PARAMETER_TEXT.test(invocation.subcommand)) return 'push';
  if (invocation && !invocation.label && SUBSTITUTED_TEXT.test(invocation.subcommand)) {
    if (/\bpush\b/.test(invocation.subcommand) || namesPushArgument([invocation.subcommand, ...invocation.args])) return 'push';
    // A substitution that is not read (`$(printf p; echo ush)`, a backtick text) may run another command or give a push: it is an unread push.
    return substitutionResult(invocation.subcommand) === null ? 'push' : null;
  }
  const action = ghPrAction(words);
  if (action !== null && SUBSTITUTED_TEXT.test(action) && words.some((word) => /\bmerge\b/.test(word))) return 'merge';
  // A parameter in the gh group or in the gh pr action: the call is unread whatever the variable holds (gh $x merge 7, gh pr "$a" 7).
  const group = ghGroup(words);
  if ((group !== null && PARAMETER_TEXT.test(group)) || (action !== null && PARAMETER_TEXT.test(action))) return 'merge';
  return null;
}
// The commands a scanning wrapper runs with -exec, -execdir, -ok or -okdir (find): the words after each of them. Its other words are operands, not commands.
const EXEC_OPTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir']);
// A word that is one variable, $NAME or ${NAME}, once its quotes are removed. The name is the first group.
const SINGLE_VARIABLE = /^\$\{?([A-Za-z_]\w*)\}?$/;
// The words a program value splits into (programReadings): white space, quotes, brackets, backticks, `;`, `|`, `=`, the `}` of ${N}, the `:-` of ${N:-X},
// and the `-` or `+` of ${N-X} and ${N+X} (only after `${NAME`, so `/opt/git-tools` stays one word).
// A word that uses a variable is `$NAME` or `${NAME` (the `{` stays in the word, so `${G:-git}` splits into `${G` and `git`).
const VALUE_SPLIT = /\s|["'()`;|=}]|:-|(?<=\$\{\w+)[-+]/;
// An expansion that names a directory, not a program: `${NAME...}`, `$(...)` or a backtick text, with no nesting, that a path separator follows. It is removed
// before the value is split, so `${ROOT}/.venv/bin/python` leaves `/.venv/bin/python`. The separator stays.
const DIRECTORY_EXPANSION = /\$\{[^{}]*\}(?=[\\/])|\$\([^()]*\)(?=[\\/])|`[^`]*`(?=[\\/])/g;
// The variable a word reads from its last path part: `$NAME` with no separator after it, or a word that starts with `${NAME` (its operator, as in `${p%/}`
// or `${p:?x}`, is not parsed; the name is read from the start). A variable in an earlier part of the path is not read.
const PATH_VARIABLE = /(?:^|[\\/])\$\{?([A-Za-z_]\w*)(?=[^\\/]*$)|^\$\{([A-Za-z_]\w*)/;

// Null when the copies of the words after the -exec options do not fit the scan budget: what those commands run is not read, so the callers refuse the call.
function execCommands(words) {
  const command = commandStart(words);
  if (!command || command.label || command.scanner !== 'find') return [];
  const runs = [];
  for (let j = command.index; j < words.length; j += 1) {
    if (!EXEC_OPTIONS.has(words[j])) continue;
    if (!chargeScan(words.length - j - 1)) return null;
    runs.push(words.slice(j + 1));
  }
  return runs;
}

// The stage of a call whose program is a parameter ($c push, env $c push, sudo "$P/git" $(echo push)): the call is read from its program word on. The
// operand of find is a path, not its program: find "$DIR" -name push reads no program there. The first operand of the other scanning wrappers is their
// program (strace $c push), as before.
function parameterProgramHit(words) {
  const command = commandStart(words);
  if (!command || command.label || command.scanner === 'find' || !PARAMETER_TEXT.test(words[command.index] ?? '')) return null;
  return programParameterHit(words, command);
}

// The programs a variable can hold, from the words of the values the text assigns to it: a word that names git or gh is that program (VALUE_SPLIT). Only the
// last part of a word decides it: a variable there is read (`G=/usr/bin/$p` holds what p holds), one in an earlier part is not (`PY="$ROOT/.venv/bin/python"`).
// A value with neither name holds neither program (`CXX=g++`, `SUDO=""`). One `seen` set serves the whole read, so each variable of the text is read once and
// the cost is linear in the size of the values; `seen` also stops `CXX="${CXX:-g++}"`.
// A variable that a trap action sets (UNDECODED, see assignedValues) can hold either program, read as UNDECODED: the action can write it in ways that are not NAME=value words
// (`printf -v p`, `read p`, `p[0]=git`, a nameref; namesWrittenBy finds these names and assignedValues stores them as UNDECODED).
function programReadings(name, assigned, seen = new Set([name])) {
  const readings = new Set();
  for (const value of assigned.get(name)) {
    if (value === UNDECODED) readings.add(UNDECODED);
    for (const word of value.replace(DIRECTORY_EXPANSION, '').split(VALUE_SPLIT)) {
      const last = word.split(/[\\/]/).pop();
      const match = PATH_VARIABLE.exec(word);
      const used = match?.[1] ?? match?.[2];
      if (used !== undefined && assigned.has(used) && !seen.has(used)) {
        seen.add(used);
        for (const reading of programReadings(used, assigned, seen)) readings.add(reading);
      }
      const program = last.toLowerCase().replace(/\.exe$/, '');
      if (program === 'git' || program === 'gh') readings.add(program);
    }
  }
  return readings;
}

// The programs of a variable, read once per map: a line can call one variable many times, and the variable can hold many values.
const programsOf = new WeakMap();
function assignedPrograms(name, assigned) {
  let programs = programsOf.get(assigned);
  if (programs === undefined) programsOf.set(assigned, (programs = new Map()));
  let readings = programs.get(name);
  if (readings === undefined) programs.set(name, (readings = programReadings(name, assigned)));
  return readings;
}

// The call with its program word read as git when the variable it is holds git (`c=git; $c reset --hard`, or the same in a trap action that assigns it):
// the words of the call as they stand otherwise. A program that holds git and another value is read as git, since the guard cannot tell which runs.
function variableProgramAsGit(tokens, assigned) {
  const command = commandStart(tokens);
  if (!command || command.label || command.scanner === 'find') return tokens;
  const program = SINGLE_VARIABLE.exec(tokens[command.index] ?? '');
  if (program === null || !assigned.has(program[1]) || !assignedPrograms(program[1], assigned).has('git')) return tokens;
  return spliceWords(tokens, command.index, ['git']);
}

// The stages of a call whose program is a variable that the text assigns (`c=git; sub=push; $c $sub origin main`), and whose subcommand, gh group or gh
// action holds a parameter (PARAMETER_TEXT: `$sub`, `${sub:-push}`, `$a$b`, `"$@"`). The values assigned to the program say which program it is (programReadings).
// A variable program the text does not assign is not read (`$cmd $args`, `"$PY" x.py merge`): the rule covers the variables of the same text, and the rest
// is the limit documented in docs/HOOKS.md. A find operand is a path, not its program; the other scanning wrappers take their first operand as the program.
function assignedProgramStages(words, assigned) {
  const command = commandStart(words);
  if (!command || command.label || command.scanner === 'find') return [];
  const program = SINGLE_VARIABLE.exec(words[command.index] ?? '');
  if (program === null || !assigned.has(program[1])) return [];
  const readings = assignedPrograms(program[1], assigned);
  const rest = words.slice(command.index + 1);
  const stageAs = {
    git: () => {
      const invocation = gitInvocation(['git', ...rest]);
      return invocation && !invocation.label && PARAMETER_TEXT.test(invocation.subcommand) ? ['push'] : [];
    },
    gh: () => (PARAMETER_TEXT.test(ghGroup(['gh', ...rest]) ?? '') || PARAMETER_TEXT.test(ghPrAction(['gh', ...rest]) ?? '') ? ['merge'] : []),
  };
  const stages = ['git', 'gh'].filter((name) => readings.has(name)).flatMap((name) => stageAs[name]());
  if (stages.length > 0 || !readings.has(UNDECODED)) return stages;
  // Either program: one stage is enough for the call to be refused.
  return [...stageAs.git(), ...stageAs.gh()].slice(0, 1);
}

// The assigned-variable stages of a command: those of the call itself, or of each command that a find -exec runs.
function assignedParameterStages(words, assigned) {
  const runs = execCommands(words);
  // Over the scan budget (see execCommands): refused as an unread push, as substitutedStage refuses it.
  if (runs === null) return ['push'];
  return (runs.length > 0 ? runs : [words]).flatMap((run) => assignedProgramStages(run, assigned));
}

// An expansion of an alias the check does not read: a '!' alias (its words are a shell text) or an alias the guard cannot read (GIT_ALIAS_UNKNOWN).
// Its text is not read. parsedDeliveryStages and deliveryTargets both use this test, so the same aliases are refused at every level of a command.
function refusedAliasExpansion(subcommand, words) {
  return words !== subcommand && (shellCommand(words) !== null || words.includes(GIT_ALIAS_UNKNOWN));
}

// The pushes and merges the second reading (parsedDestructiveLabel) reads, in order, as 'push', 'merge' and 'head' (a move of HEAD), and as 'hidden-push' and 'hidden-merge' for a push or merge a substitution hides (substitutedStage). It follows the shell texts a command runs itself (sh -c), not alias texts: an alias text the check does not read is marked 'alias' at every level (refusedAliasExpansion), and deliveryTargets refuses the call for that mark. A text too large to read is marked 'oversized' and reported with its reason. A text
// the parser cannot read with a nesting too deep, an ambiguous construct or an unterminated here-document gives none here (deliveryStages returns early);
// commandLabels reports those as an unknown label. Other parse errors are read as far as the parser goes.
export function parsedDeliveryStages(command) {
  const previousBudget = activeBudget;
  activeBudget ??= commandBudget(command);
  try {
    return deliveryStages(command, new Map(), []);
  } finally {
    activeBudget = previousBudget;
  }
}

function deliveryStages(command, inherited, out) {
  if (inheritedSpent()) {
    out.push('oversized');
    return out;
  }
  const parsed = tokenizeBash(command);
  if (parsed.errors.some((e) => e.kind === 'too-deep' || e.kind === 'ambiguous') || hasUnterminatedHeredoc(parsed.tokens, parsed.heredocs)) return out;
  const subcommands = parsedSubcommands(command, parsed.tokens, parsed.heredocs);
  // The variables of the text and those it inherits from the shell text that runs it, as destructiveCommandLabel reads them. An alias text is not read here.
  const assigned = assignedValues(subcommands, inherited);
  for (const subcommand of subcommands) {
    for (const words of expandGitAliases(subcommand, ownAssigned(subcommand, assigned))) {
      // An alias the check does not read is marked at every level, whatever else the text names.
      if (refusedAliasExpansion(subcommand, words)) out.push('alias');
      if (destructiveLabel(words) === LABELS.push) out.push('push');
      else if (isGhPrMerge(words)) out.push('merge');
      else if (movesHead(words)) out.push('head');
      // A push or merge a substitution hides from the first reading has a marker of its own: deliveryTargets refuses it as unread whatever the other counts are.
      if (words === subcommand) {
        const hidden = substitutedStage(words);
        if (hidden !== null) out.push(`hidden-${hidden}`);
        for (const stage of assignedParameterStages(words, assigned)) out.push(`hidden-${stage}`);
      }
      // A shell text the command runs itself (sh -c TEXT) is read as part of this text, with its variables. An alias text (an expansion) is not read.
      const nestedCommand = words === subcommand ? shellCommand(words) : null;
      // One too large to read gets the mark of an unread alias, which the delivery check refuses.
      if (nestedCommand === null) continue;
      if (nestedCommand.includes(OVERSIZED)) out.push('oversized');
      else deliveryStages(nestedCommand, assigned, out);
    }
  }
  return out;
}

// The bodies of here-documents that are data, as [start, end) ranges of the text: the body of a `cat <<delimiter` that is the whole of a substitution,
// when that substitution is a word part of a git commit, gh pr or gh issue on the command line (see catDataRange). Any other body is read as a command,
// including the body of a cat with a pipe, a redirection or another command, and the body of a substitution of any other command or of a backtick text.
function dataHeredocRanges(command) {
  const parsed = tokenizeBash(command);
  if (parsed.heredocs.length === 0 || parsed.errors.length > 0 || hasUnterminatedHeredoc(parsed.tokens, parsed.heredocs)) return [];
  const ranges = [];
  const isTextCommand = (words) => {
    const [first, second] = words.map((word) => decodedWordValue(word, command));
    return (first === 'git' && second === 'commit') || (first === 'gh' && (second === 'pr' || second === 'issue'));
  };
  for (const simple of simpleCommands(parsed.tokens)) {
    if (!isTextCommand(simple.words)) continue;
    for (const word of simple.words) {
      for (const substitution of directSubstitutions(word.parts)) {
        const range = catDataRange(substitution.tokens, parsed.heredocs, command);
        if (range !== null) ranges.push(range);
      }
    }
  }
  return ranges;
}

// The range of the body of a here-document that is the whole text of a substitution: `cat <<delimiter` or `cat <<-delimiter` with nothing else but
// line breaks (no other command, pipe, redirection or operator). An unquoted body with a dollar or a back quote is not data. Null for any other text.
function catDataRange(tokens, heredocs, command) {
  if (tokens.some((token) => token.type === 'op' && token.value !== '\n')) return null;
  const commands = simpleCommands(tokens);
  if (commands.length !== 1) return null;
  const [cat] = commands;
  if (cat.words.length !== 1 || decodedWordValue(cat.words[0], command) !== 'cat' || cat.redirs.length !== 1) return null;
  const redir = cat.redirs[0];
  if (redir.value !== '<<' && redir.value !== '<<-') return null;
  const doc = heredocs.find((h) => h.redirStart === redir.start);
  if (!doc || !doc.terminated || (!doc.quoted && /[$`]/.test(doc.body))) return null;
  return [doc.start, doc.end];
}

// The simple commands of a token list, each with its words, its redirections and the operators before and after it (null at the ends).
function simpleCommands(tokens) {
  const out = [];
  let current = null;
  let lastOp = null;
  for (const token of tokens) {
    if (token.type === 'op') {
      if (current) {
        current.after = token.value;
        out.push(current);
        current = null;
      }
      lastOp = token.value;
    } else if (token.type === 'word' || token.type === 'redir') {
      if (!current) {
        current = { words: [], redirs: [], before: lastOp, after: null };
        lastOp = null;
      }
      if (token.type === 'word') current.words.push(token);
      else current.redirs.push(token);
    }
  }
  if (current) out.push(current);
  return out;
}

// Blanks the ranges of a text: each character of a range becomes a blank, a newline stays, so the offsets of the text do not change.
function blankRanges(text, ranges) {
  let out = text;
  for (const [start, end] of ranges) {
    out = out.slice(0, start) + out.slice(start, end).replace(/[^\n]/g, ' ') + out.slice(end);
  }
  return out;
}

// The pushes and merges of a command, each with the directory it runs in: { stage, dir, targetUncertain, unread }, stage push or merge. The directory of
// a top-level push or merge is the directory of the shell when it runs (topLevelSegments follows cd, pushd, popd and subshells) and git -C adds to it.
// A push or merge nested in a shell text, or one the walk does not place, has an uncertain directory. A count of pushes and merges that differs
// from the second reading (parsedDeliveryStages) leaves one target unread, which the delivery check refuses. The delivery check
// (delivery-check-hook.mjs) runs its check in each of these directories.
export function deliveryTargets(command, cwd) {
  const found = [];
  const previousBudget = activeBudget;
  activeBudget = commandBudget(command);
  try {
    // The data bodies of here-documents are blanked first: their words are not commands, as the second reading (parsedDeliveryStages) does not read them.
    const commands = shellCommands(blankRanges(command, dataHeredocRanges(command)));
    const topLevel = commands.length;
    const segments = topLevelSegments(command, cwd);
    // The variables the commands assign: the environment their git commands read their aliases from, as destructiveCommandLabel reads them.
    const assigned = assignedValues(commands);
    // A top-level push or merge takes its location from the segment of the walk that reads the same words, searched from the segment after the last
    // one matched: the walk and this splitter list the same commands in the same order.
    let cursor = 0;
    for (let index = 0; index < commands.length; index += 1) {
      const tokens = commands[index];
      const nestedCommand = shellCommand(tokens);
      // An oversized text is not read here; parsedDeliveryStages marks it, and the delivery check refuses the call.
      if (nestedCommand !== null && !nestedCommand.includes(OVERSIZED)) appendAll(commands, shellCommands(nestedCommand));
      // The commands the words run as destructiveCommandLabel reads them: the words as they stand (the first), then each alias expansion. Only a
      // command with an alias, a push or a merge is placed; the cursor moves past those alone.
      const expansions = expandGitAliases(tokens, ownAssigned(tokens, assigned));
      const relevant = expansions.length > 1 || destructiveLabel(tokens) === LABELS.push || isGhPrMerge(tokens);
      if (!relevant) continue;
      const at = index < topLevel && segments !== null ? segments.findIndex((segment, i) => i >= cursor && sameWords(segment, tokens)) : -1;
      if (at !== -1) cursor = at + 1;
      const location = at === -1 ? null : segments[at].before;
      for (const words of expansions) {
        // An alias the check does not read is refused whatever it runs (refusedAliasExpansion). Its text is not read; the call gets an alias mark
        // (alias: true), which the delivery check refuses first. An alias in a shell text, which this walk does not read with the variables of that text, is
        // marked by parsedDeliveryStages and added below.
        if (refusedAliasExpansion(tokens, words)) {
          found.push({ stage: 'push', dir: cwd, targetUncertain: true, unread: true, alias: true });
          continue;
        }
        const isPush = destructiveLabel(words) === LABELS.push;
        if (!isPush && !isGhPrMerge(words)) continue;
        const stage = isPush ? 'push' : 'merge';
        if (location === null) {
          found.push({ stage, dir: cwd, targetUncertain: true });
          continue;
        }
        if (isPush) {
          const target = chdirWrapped(words) ? { dir: location.dir, targetUncertain: true } : destructiveTarget(LABELS.push, words, location);
          found.push({ stage, dir: target.dir, targetUncertain: target.targetUncertain });
        } else {
          const uncertain = location.uncertain || chdirWrapped(words) || setsGitLocation(words, commandStart(words));
          found.push({ stage, dir: location.dir, targetUncertain: uncertain });
        }
      }
    }
    // The second reading counts the pushes and merges of the command. A count that differs from the found ones (in either direction) means a push or
    // merge that cannot be placed. A push or merge that a substitution hides from the first reading has its directory unread (a substitution can hold
    // -C DIR or a cd), whatever the counts are. Both mark an unread target of the same stage, and each stage gets at most one of them.
    activeBudget = freshBudget();
    const read = parsedDeliveryStages(command);
    const unreadStages = new Set();
    for (const stage of ['push', 'merge']) {
      const known = found.filter((target) => target.stage === stage && !target.alias).length;
      if (read.filter((s) => s === stage).length !== known) unreadStages.add(stage);
    }
    for (const marker of read) {
      if (marker.startsWith('hidden-')) unreadStages.add(marker.slice('hidden-'.length));
    }
    // One alias target refuses the call, whichever reading finds the alias first; the counts above do not include it.
    // A text too large to read, or the inherited variables that are too large, is refused as unread with its reason, not as an alias.
    if (read.includes('oversized')) found.push({ stage: 'push', dir: cwd, targetUncertain: true, unread: true, why: OVERSIZED_LABEL });
    if (read.includes('alias') && !found.some((target) => target.alias)) found.push({ stage: 'push', dir: cwd, targetUncertain: true, unread: true, alias: true });
    for (const stage of unreadStages) found.push({ stage, dir: cwd, targetUncertain: true, unread: true });
    return found;
  } finally {
    activeBudget = previousBudget;
  }
}

// The value of a word as bash reads it: quote removal as wordValue does it, and each $'...' part decoded by ansiValue. A part that
// does not decode gives UNDECODED in its place.
function decodedWordValue(word, source) {
  return word.parts.map((part) => (part.kind === 'ansi' ? (ansiValue(part.text) ?? UNDECODED) : wordValue({ parts: [part] }, source))).join('');
}

// Subcommands in the convention of the shared parser: operators split the list, a word is its value with quotes
// removed, and the substitutions inside a word are listed after the subcommand that holds them. The word after a
// redirection is the target of that redirection, not an argument of the command. A substitution inside it still runs,
// so it is listed. The here-document bodies come last: an unquoted body is expanded like a double-quoted string, so its
// substitutions run, and the body itself is not a command. A quoted body has no parts and is skipped.
// A nested token list (a $(...) or a backtick text) is parsed once: the pipelines that hold a here-document read it again through their
// subcommands, and it is the same tokens each time.
const nestedSubcommands = new WeakMap();
// withNested false reads only the simple commands of the tokens, not those in their substitutions.
function parsedSubcommands(source, tokens, heredocs = [], withNested = true) {
  const subs = [];
  let current = [];
  let pending = [];
  let target = false;
  const nested = (parts) => {
    if (!withNested) return;
    for (const part of parts) {
      if (part.tokens) {
        let nestedSubs = nestedSubcommands.get(part.tokens);
        if (nestedSubs === undefined) {
          // A backtick text is a command text of its own, with the here-documents read inside it.
          const backtick = part.kind === 'backtick';
          const text = backtick ? part.text.replace(/\\([`\\$])/g, '$1') : source;
          nestedSubs = parsedSubcommands(text, part.tokens, backtick ? part.heredocs : []);
          nestedSubcommands.set(part.tokens, nestedSubs);
        }
        appendAll(pending, nestedSubs);
      }
      if (part.parts) nested(part.parts);
    }
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type === 'word') {
      // {name}>file has no command word: the redirection that follows it starts at the end of the word.
      const next = tokens[index + 1];
      const descriptor =
        next?.type === 'redir' &&
        next.start === token.end &&
        isDescriptorName(token);
      if (!target && !descriptor) current.push(decodedWordValue(token, source));
      target = false;
      nested(token.parts);
    } else if (token.type === 'redir') {
      // A here-document delimiter is kept by the lexer in token.target, not as a token of its own.
      target = token.value !== '<<' && token.value !== '<<-';
    } else if (token.type === 'op') {
      if (current.length) subs.push(current);
      appendAll(subs, pending);
      current = [];
      pending = [];
      target = false;
    }
  }
  if (current.length) subs.push(current);
  appendAll(subs, pending);
  pending = [];
  for (const doc of heredocs) {
    if (!doc.quoted && doc.parts) nested(doc.parts);
  }
  appendAll(subs, pending);
  return subs;
}

// Each text is checked once per call and set of inherited assignments. A text that appears twice (a bash -c string nested in a substitution) returns
// null the second time, as it did the first time: a label would have ended the call. Without this, nested bash -c
// strings double the work at every level.
// A text nested deeper than the tokenizer goes (too-deep) is not read to its end, so this guard cannot tell whether a git command
// sits in the part it did not read. It refuses such a text; the label names the reason. An arithmetic end that bash may read two
// ways (ambiguous: an apostrophe is a quote or data there), or that cannot be ended within the scan limit, the budget or the text, is
// refused the same way, and so is an unclosed $[, a $'...' inside ${...}, $((...)) or $[...] that sits in double quotes or in an unquoted here-document body (a $[...] anywhere), whose text holds a dollar, a back quote, a double quote or the character that closes or opens its construct, or whose $' is unclosed (shell-parse.mjs),
// a '<(' or '>(' in an unquoted ${ } (the lexer does not read the substitution there), a backslash-newline that bash joins into $[, $((, $' or $", a backslash-newline between < or > and ( in an extglob or array group, and a backslash-newline
// in the text that bash joins into the end of $(( or (( (inside the expression or between its two closing parentheses). The splitter runs first and
// keeps its own label for a git command it finds before that point. A here-document delimiter that does not decode (an ANSI-C escape this
// lexer does not read), or that has a backslash-newline bash joins into it, is refused the same way, and so is an unquoted here-document whose backslash-newline bash joins into a closing line
// (the two readings end the body on different lines), and a here-document with no closing line: the rest of its text is its body, and a
// command after a closing line this guard cannot find would be hidden there. The /dev guard refuses the same errors with the same labels
// (dev-guard.mjs); the unclosed here-document is denied by the shell checks instead (check heredoc). A redirection operator that a backslash-newline splits is refused with the delimiter label.
const TOO_DEEP_LABEL = 'nest too deep to inspect';
const AMBIGUOUS_LABEL = 'ambiguous arithmetic end to inspect';
const DELIMITER_LABEL = 'ambiguous here-document delimiter to inspect';
const UNTERMINATED_LABEL = 'unterminated here-document to inspect';
// A $'...' word whose escapes do not decode is refused the same way where its value decides the verdict: as a command word, as a word before
// the subcommand of git (an option or the subcommand itself), as an argument of a destructive subcommand (reset, clean, branch, checkout,
// restore), and as the text of a shell (bash -c). A word of any other argument is not read, so a commit message with an escape passes.
const UNDECODED_LABEL = 'ambiguous ANSI-C word to inspect';
// A git command under xargs whose command word or subcommand comes from the input is not known: it is refused.
const XARGS_LABEL = 'command from xargs input to inspect';
// A shell text that the input of xargs or parallel completes (its script, or its positional parameters): not known, refused.
const INPUT_LABEL = 'command from input to inspect';
// A git word in the call of parallel, or a shell text it holds that names git: the command, a value or an option (parallelLabel).
const PARALLEL_LABEL = 'git in parallel arguments to inspect';
const XARGS_LABELS = new Map([
  ['reset', LABELS.hardReset],
  ['clean', LABELS.clean],
  ['branch', LABELS.forceDelete],
  ['checkout', LABELS.checkout],
  ['restore', LABELS.restore],
]);

// True when a here-document at any depth of a text has no closing line: among the here-documents of the text (the ones in the body of
// another here-document included) and, recursively, among those of every backtick text in the text, in the tokens and in the bodies.
function hasUnterminatedHeredoc(tokens, heredocs) {
  if (heredocs.some((h) => !h.terminated)) return true;
  const inBodies = heredocs.flatMap((h) => (h.parts ? heldLists(h.parts) : []));
  return unterminatedBacktick(tokenLists(tokens)) || unterminatedBacktick(inBodies);
}

// True when one of the lists holds, at any depth, a backtick text with a here-document that has no closing line. A $(...) is entered, and
// the backtick texts in it are checked with their own here-documents (the walk enters each list once).
function unterminatedBacktick(lists) {
  return lists.some((part) =>
    part.kind === 'backtick' ? hasUnterminatedHeredoc(part.tokens, part.heredocs) : unterminatedBacktick(tokenLists(part.tokens)),
  );
}

// The parts a part list holds that are token lists ($(...) and backtick texts), at any depth, without entering one: the caller reads
// each list with its own text. Walking through the lists would read a list once per enclosing list.
function heldLists(parts, found = []) {
  for (const part of parts) {
    if (part.tokens) found.push(part);
    if (part.parts) heldLists(part.parts, found);
  }
  return found;
}

// The token lists held by the words and the redirection targets of a token list (see heldLists).
function tokenLists(tokens) {
  const found = [];
  for (const token of tokens) {
    if (token.type === 'word') heldLists(token.parts, found);
    else if (token.type === 'redir' && token.target) heldLists(token.target.parts, found);
  }
  return found;
}

// The here-documents of a text by the position of their << token: redirStart is the start of that token, so a token finds its here-document
// by one lookup.
const heredocsByStart = (heredocs) => new Map(heredocs.map((h) => [h.redirStart, h]));

// The operators that join the commands of one pipeline: a here-document fed through them reaches the next command.
const PIPELINE_JOINS = new Set(['|', '|&']);
// The operators that end a pipeline outside a group (pipelinesOf). A newline ends one too, unless a join stands before it.
const LIST_ENDS = new Set([';', '&&', '||', '&', ';;', ';&', ';;&']);
// The reserved words that do not name a command: a command after them is read as usual (if, then, fi, ! and the like). Of the compound commands, these open
// one that closes with the word that closes it (if ... fi, for ... done, case ... esac). A word in this set leads into a command word.
const CONTROL_WORDS = new Set(['if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', '!', 'time']);
const COMPOUND_OPENERS = new Set(['if', 'for', 'while', 'until', 'case']);
const COMPOUND_CLOSERS = new Set(['fi', 'done', 'esac']);
const COMMAND_LEADERS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', 'time']);

// The here-documents whose body a shell runs as its script: the redirection sits in a pipeline that holds a shell command (bash <<EOF,
// cat <<EOF | sh). The body is then command text, which the splitter reads as lines. A body fed to any other command is data (cat > file <<EOF).
// Each entry is { text, sourced }; sourced is true when such a shell sets a config source of its own (HOME=x bash <<EOF, see setsSource).
// The substitutions of the text are read the same way, each with the here-documents of its own text (a backtick text has its own; a $(...)
// shares the here-documents of the text that holds it). docAt maps the start of a here-document's << token to the here-document.
function scriptBodies(source, tokens, docAt) {
  const bodies = [];
  for (const pipeline of pipelinesOf(source, tokens)) {
    const docs = pipeline.flatMap((token) => (token.type === 'redir' && docAt.has(token.start) ? [docAt.get(token.start)] : []));
    const fed = [...hereStringTexts(source, pipeline), ...pipedEchoTexts(source, pipeline)];
    const shells = docs.length > 0 || fed.length > 0 ? pipelineShells(source, pipeline) : [];
    if (shells.length === 0) continue;
    const sourced = shells.some(setsSource);
    appendAll(bodies, docs.map((doc) => ({ text: heredocText(doc), sourced })));
    appendAll(bodies, fed.map((text) => ({ text, sourced })));
  }
  appendAll(bodies, listBodies(source, tokenLists(tokens), docAt));
  // The substitutions of an unquoted body are read whatever reads the body: bash runs them when it expands the body, so a shell in one of them
  // reads its own here-document. Their lists are the parts of the body, not the tokens, so they are read from the parts here.
  for (const token of tokens) {
    const doc = token.type === 'redir' ? docAt.get(token.start) : undefined;
    if (doc && !doc.quoted && doc.parts) appendAll(bodies, listBodies(source, heldLists(doc.parts), docAt));
  }
  return bodies;
}

// The text of the here-strings of a pipeline (bash <<< 'text'): a shell in the pipeline reads it as a script.
function hereStringTexts(source, pipeline) {
  const texts = [];
  pipeline.forEach((token, index) => {
    const next = pipeline[index + 1];
    if (token.type === 'redir' && token.value === '<<<' && next?.type === 'word') texts.push(decodedWordValue(next, source));
  });
  return texts;
}

// Within a compound command (if, for, while, until, case) every echo or printf counts as one in a group: all of them reach the pipe that ends it.
// The texts a pipe hands to the next command when an echo or printf writes them (echo 'git reset --hard' | sh). The last echo or printf that
// ends before a pipe is the one that writes to it; a group ({ echo ...; } | sh) hands over its last command. A shell at the end of the pipe reads
// the text as a script.
function pipedEchoTexts(source, pipeline) {
  const texts = [];
  let words = [];
  let depth = 0; // the groups ( ) and { } open at the token being read
  let candidate = null; // the texts of the last command that ended since the last pipe, when it is an echo or printf outside a group
  let compound = 0; // the compound commands open at the token being read
  let grouped = []; // the texts of the echo and printf commands of the groups since the last pipe: a group hands all of them to the pipe
  const endCommand = () => {
    if (words.length === 0) return;
    const printed = printedTexts(words);
    words = [];
    if (depth > 0 || compound > 0) {
      if (printed !== null) appendAll(grouped, printed);
      candidate = null;
    } else candidate = printed;
  };
  for (const token of pipeline) {
    if (token.type === 'op') {
      endCommand();
      if (token.value === '|' || token.value === '|&') {
        if (candidate !== null) appendAll(texts, candidate);
        appendAll(texts, grouped);
        candidate = null;
        grouped = [];
      } else if (token.value === '(') depth += 1;
      else if (token.value === ')') depth = Math.max(0, depth - 1);
    } else if (token.type === 'word') {
      const text = decodedWordValue(token, source);
      if (words.length > 0) words.push(text);
      else if (text === '{') depth += 1;
      else if (text === '}') depth = Math.max(0, depth - 1);
      else if (COMPOUND_OPENERS.has(text)) compound += 1;
      else if (COMPOUND_CLOSERS.has(text)) compound = Math.max(0, compound - 1);
      else if (!CONTROL_WORDS.has(text)) words.push(text);
    }
  }
  return texts;
}

// The texts that echo or printf writes for its words (the first word names the command, a path such as /bin/echo counts by its last part),
// or null for another command. echo drops its leading -n, -e and -E options and writes its arguments joined by spaces, with escapes read;
// printf writes its format with each conversion taking the next argument, and repeats the format while arguments remain. The arguments are
// also returned on their own, so a text read word by word is not missed. Escapes are read as an interpreting shell (dash echo, echo -e, printf) reads them.
function printedTexts(words) {
  const name = words[0].split('/').pop();
  const args = words.slice(1);
  if (name === 'echo') {
    let start = 0;
    while (start < args.length && /^-[neE]+$/.test(args[start])) start += 1;
    const rest = args.slice(start);
    const joined = rest.join(' ');
    // Escapes only shorten the text, so the joined text bounds the text echo -e writes as well.
    if (joined.length > PRINTED_LIMIT) return [OVERSIZED];
    return [joined, unescapeText(joined).text, ...rest];
  }
  if (name === 'printf') {
    // printf -- FORMAT: the -- ends the options and is not part of the format.
    const operands = args[0] === '--' ? args.slice(1) : args;
    if (operands.length === 0) return [];
    const format = operands[0];
    const values = operands.slice(1);
    // bash prints a \c in a format as two characters; zsh and /usr/bin/printf end the output there, so both readings are candidates
    return [...printfTexts(format, values, true), ...printfTexts(format, values, false)];
  }
  return null;
}

// The text printf writes for format and values, as [text, ...values], or [OVERSIZED] when too large. A \c in the format ends the output when stopsAtC, and is two characters otherwise.
function printfTexts(format, values, stopsAtC) {
    let out = '';
    let next = 0;
    let consumed;
    let stopped = false;
    do {
      const before = next;
      for (let k = 0; k < format.length; k += 1) {
        const char = format[k];
        let escape = char === '\\' ? escapeAt(format, k) : null;
        if (escape !== null && escape.stop) {
          // \c ends the output, or is two plain characters (bash) when the format is read literally
          if (stopsAtC) {
            stopped = true;
            break;
          }
          escape = null;
        }
        if (escape !== null) {
          out += escape.text;
          k = escape.end - 1;
        } else if (char === '%') {
          // %%, or a conversion (flags, width and precision, then s, b, d, q or c); %b reads the escapes of its argument, as printf does
          CONVERSION.lastIndex = k;
          const match = CONVERSION.exec(format);
          if (match === null) out += char;
          else {
            k = CONVERSION.lastIndex - 1;
            if (match[0] === '%%') out += '%';
            else {
              const value = values[next] ?? '';
              next += 1;
              if (match[0].endsWith('b')) {
                // %b reads the escapes of its argument; a \c there ends the whole output
                const decoded = unescapeText(value);
                out += decoded.text;
                if (decoded.stopped) {
                  stopped = true;
                  break;
                }
              } else out += value;
            }
          }
        } else out += char;
        // refused as soon as the text passes the limit, so a repeated format never builds the huge string
        if (out.length > PRINTED_LIMIT) return [OVERSIZED];
      }
      if (stopped) break;
      consumed = next > before;
    } while (consumed && next < values.length);
    return [out, ...values];
}

// The longest text that echo or printf writes and the guard reads; a longer one is OVERSIZED, which the caller refuses when it feeds a shell.
const PRINTED_LIMIT = 64 * 1024;
// A conversion of printf: %%, or flags, width and precision, then one of s, b, d, q, c.
// A width starts at 1-9: the zeros before it are flags, so a run of zeros is matched in one pass (no quadratic backtracking).
const CONVERSION = /%(?:%|[-+ #0]*(?:[1-9]\d*)?(?:\.\d+)?[sbdqc])/y;

// The body of an escape after its backslash: \xH or \xHH (hex), \uH to \uHHHH and \UH to \UHHHHHHHH (code points), \0NNN or \NNN (octal), or one character (\e, \n and the other C escapes, or an
// unknown character that stands for itself). A sticky match, so the alternatives never overlap under a repeat.
const ESCAPE_BODY = /x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|0[0-7]{0,3}|[1-7][0-7]{0,2}|[\s\S]/y;
const SIMPLE_ESCAPES = { a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

// The text of a code point (\u, \U). A value that is no character (above U+10FFFF, or a surrogate) reads as U+FFFD, which no command word contains.
function codePointText(value) {
  return value <= 0x10ffff && (value < 0xd800 || value > 0xdfff) ? String.fromCodePoint(value) : '\uFFFD';
}

function decodeEscape(body) {
  if (body[0] === 'x' && body.length > 1) return String.fromCharCode(Number.parseInt(body.slice(1), 16));
  if ((body[0] === 'u' || body[0] === 'U') && body.length > 1) return codePointText(Number.parseInt(body.slice(1), 16));
  if (/^[0-7]+$/.test(body)) return String.fromCharCode(Number.parseInt(body, 8) & 0xff);
  return SIMPLE_ESCAPES[body] ?? body;
}

// The escape a backslash at index at of text starts, as echo or printf reads it: its text and the index after it. Null when no character follows. A \c gives stop: true, as it ends the output.
function escapeAt(text, at) {
  ESCAPE_BODY.lastIndex = at + 1;
  const match = ESCAPE_BODY.exec(text);
  if (match === null) return null;
  if (match[0] === 'c') return { text: '', end: ESCAPE_BODY.lastIndex, stop: true };
  return { text: decodeEscape(match[0]), end: ESCAPE_BODY.lastIndex };
}

// The text an interpreting reader (echo -e, printf %b) writes for text; stopped is true when a \c ended the output there.
function unescapeText(text) {
  let out = '';
  for (let k = 0; k < text.length; k += 1) {
    const escape = text[k] === '\\' ? escapeAt(text, k) : null;
    if (escape === null) out += text[k];
    else if (escape.stop) return { text: out, stopped: true };
    else {
      out += escape.text;
      k = escape.end - 1;
    }
  }
  return { text: out, stopped: false };
}

// The pipelines of a token list, each a run of its tokens. A pipeline ends at a list operator (LIST_ENDS) or at a newline outside a group ( ) or { } and outside a compound command (if, for, while, until, case).
// Inside a group no operator ends it, so the group stays one member of the pipeline it stands in (a conservative reading). A newline or a comment
// after | or |& does not end the pipeline, as bash reads it.
function pipelinesOf(source, tokens) {
  const found = [];
  let current = [];
  let depth = 0; // the groups open here: ( and the word {, until ) and the word }
  let compound = 0; // the compound commands open here: until their closing word (fi, done, esac)
  let commandStart = true; // the next word is a command word: at the start, after an operator, or after a word that leads into a command
  let joined = false; // the last token that is neither a comment nor a newline after a join is | or |&
  for (const token of tokens) {
    current.push(token);
    if (token.type === 'comment') continue;
    if (token.type === 'op' && token.value === '\n' && joined) continue;
    joined = token.type === 'op' && PIPELINE_JOINS.has(token.value);
    if (token.type === 'op') {
      commandStart = true;
      if (token.value === '(') depth += 1;
      else if (token.value === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0 && compound === 0 && (LIST_ENDS.has(token.value) || token.value === '\n')) {
        found.push(current);
        current = [];
      }
    } else if (token.type === 'word') {
      const text = decodedWordValue(token, source);
      if (text === '{') depth += 1;
      else if (text === '}') depth = Math.max(0, depth - 1);
      else if (commandStart && COMPOUND_OPENERS.has(text)) compound += 1;
      else if (commandStart && COMPOUND_CLOSERS.has(text)) compound = Math.max(0, compound - 1);
      commandStart = text === '{' || COMMAND_LEADERS.has(text);
    }
  }
  if (current.length > 0) found.push(current);
  return found;
}

// The simple commands of a pipeline, not those in its substitutions: a substitution does not get the pipeline's input. A shell among them that reads
// its standard input runs the text that reaches it.
function pipelineShells(source, pipeline) {
  return parsedSubcommands(source, pipeline, [], false).filter((words) => {
    const command = commandStart(words);
    return Boolean(command) && SHELL_NAMES.has(command.executable) && shellReadsStdin(command, words);
  });
}

// Whether a shell reads its standard input as its script. It does not when its words give it one (bash -c TEXT, bash FILE). It does when they give
// none (bash, bash -s, bash -). A word that is not decoded may be the script option or -s, so it counts as standard input.
function shellReadsStdin(command, words) {
  const spec = SHELL_OPTIONS.get(command.executable) ?? POSIX_SHELL_OPTIONS;
  return spec.readings.some((nextValue) => {
    const reading = readShellOptions(command, words, spec, nextValue);
    return reading.readsStdin || reading.texts.some((text) => text.includes(UNDECODED));
  });
}

// The text a here-document gives its reader: a <<- body without the leading tabs of its lines (bash removes them), and an unquoted body with \$ and
// \` read as the characters they stand for. A quoted body is read as it is.
function heredocText(doc) {
  const body = doc.strip ? doc.body.replace(/^\t+/gm, '') : doc.body;
  return doc.quoted ? body : body.replace(/\\([$`])/g, '$1');
}

// The texts that scriptBodies finds in the substitutions of the given token lists. A backtick text is read with its own here-documents.
function listBodies(source, lists, docAt) {
  const bodies = [];
  for (const part of lists) {
    const backtick = part.kind === 'backtick';
    const text = backtick ? part.text.replace(/\\([`\\$])/g, '$1') : source;
    appendAll(bodies, scriptBodies(text, part.tokens, backtick ? heredocsByStart(part.heredocs) : docAt));
  }
  return bodies;
}

// topLevel: the command is the command line itself (see destructiveLabel): its pushes may be exempt under the team PR flow.
function parsedDestructiveLabel(command, seen = new Set(), inherited = new Map(), topLevel = false) {
  // A text is read once for each set of inherited assignments: under other assignments the same text may run another alias.
  const budget = activeBudget ?? freshBudget();
  if (budget.inherited < 0) return OVERSIZED_LABEL;
  const key = JSON.stringify([command, [...inherited]]);
  budget.inherited -= key.length;
  if (seen.has(key)) return null;
  seen.add(key);
  const parsed = tokenizeBash(command);
  if (parsed.errors.some((e) => e.kind === 'too-deep')) return TOO_DEEP_LABEL;
  const ambiguous = parsed.errors.find((e) => e.kind === 'ambiguous');
  if (ambiguous) return ambiguous.what === '<<' ? DELIMITER_LABEL : AMBIGUOUS_LABEL;
  if (hasUnterminatedHeredoc(parsed.tokens, parsed.heredocs)) return UNTERMINATED_LABEL;
  const subcommands = parsedSubcommands(command, parsed.tokens, parsed.heredocs);
  const assigned = assignedValues(subcommands, inherited);
  for (const subcommand of subcommands) {
    const own = ownAssigned(subcommand, assigned);
    for (const words of expandGitAliases(subcommand, own)) {
      const label = destructiveLabel(words, own, topLevel && words === subcommand);
      if (label && !isSkipped(label)) return label;
      const nestedCommand = shellCommand(words);
      if (nestedCommand !== null) {
        // The text of an alias is read through aliasTextLabel, which counts the depth of the chain.
        const nestedLabel = words === subcommand ? textLabel(nestedCommand, seen, own) : aliasTextLabel(nestedCommand, seen, own);
        if (nestedLabel && !isSkipped(nestedLabel)) return nestedLabel;
      }
    }
  }
  // A body that a shell runs is command text: it is read the way a command line is, so a hook-bypass commit in it keeps its label.
  // Each body is read again as text, so its length, and the length of the variables it inherits, is charged to the text budget, empty bodies
  // included: nested here-documents read at most the budget allows.
  // The body inherits the variables of the text, as the text of bash -c does, so the same aliases are read in it.
  for (const { text, sourced } of scriptBodies(command, parsed.tokens, heredocsByStart(parsed.heredocs))) {
    const child = sourced ? new Map(assigned).set(CONFIG_WRITTEN, ['']) : assigned;
    budget.remaining -= text.length + JSON.stringify([...child]).length;
    if (budget.remaining < 0) return OVERSIZED_LABEL;
    const label = parsedDestructiveLabel(text, seen, child);
    if (label && !isSkipped(label)) return label;
  }
  return null;
}

// The snapshot of a destructive command's target. Push changes no tree and is not snapshotted. A branch deletion keeps the tips of the
// branches (branch-tips.json), not the tree. Any other label keeps the tree: the tracked changes, diff.patch, and the untracked files the
// command would remove.
function snapshotTarget(target, directory, cleanLabel, deadline) {
  // The snapshots of a line share one time budget: one that starts after it is spent copies nothing and says so.
  const budgetMs = deadline - Date.now();
  if (budgetMs <= 0) return { path: null, stashRef: null, snapshotComplete: false, incompleteReasons: ['budget'] };
  if (target.label === LABELS.forceDelete) {
    const dir = target.targetUncertain ? directory : target.dir;
    const branches = (target.gitArgs ?? []).filter((arg) => arg !== '--' && !arg.startsWith('-'));
    const path = preserveBranchTips(dir, branches);
    const reasons = [];
    if (target.targetUncertain) reasons.push('target-unknown');
    if (path === null) reasons.push('no-repository');
    return { path, stashRef: null, snapshotComplete: reasons.length === 0, incompleteReasons: reasons };
  }
  if (target.label === LABELS.stashRemove) {
    // git stash drop and clear remove the entries they name (every entry for clear): the commit of each entry is what the snapshot keeps.
    const refs = stashRefsOf(target);
    if (refs === null) return { path: null, stashRef: null, snapshotComplete: false, incompleteReasons: ['target-unknown'] };
    const path = preserveRefTips(target.dir, refs);
    return { path, stashRef: null, snapshotComplete: path !== null, incompleteReasons: path === null ? ['no-repository'] : [] };
  }
  if (target.label === LABELS.branchOverwrite) {
    // git branch -f, -M or -C overwrites the branch it names: the tip of that branch is what the snapshot keeps.
    const name = overwrittenBranch(target.gitArgs);
    if (name === null || target.targetUncertain || !LITERAL_PATH.test(name)) {
      return { path: null, stashRef: null, snapshotComplete: false, incompleteReasons: ['target-unknown'] };
    }
    const path = preserveBranchTips(target.dir, [name]);
    return { path, stashRef: null, snapshotComplete: path !== null, incompleteReasons: path === null ? ['no-repository'] : [] };
  }
  if (target.label === LABELS.worktreeForce) {
    // git worktree remove --force deletes the work tree it names, not the directory it runs in: that work tree is what the snapshot copies.
    // Ignored files are copied too (-ffdx lists them), except the dependency and build directories in skipIgnoredDirs: they would use up the
    // snapshot budget and refuse every removal. The note names the directories it leaves out.
    const path = worktreePathOf(target);
    if (path === null) return { path: null, stashRef: null, snapshotComplete: false, incompleteReasons: ['target-unknown'] };
    return preserveDirtyWorktree(path, {
      maxBytes: preserveMaxBytesFromEnv(process.env.OMC_PRESERVE_MAX_BYTES),
      cleanArgs: ['-ffdx'],
      // A named directory that is not a work tree top is copied alone, not as the work tree around it.
      workTreeRoot: true,
      skipIgnoredDirs: ['node_modules', 'dist', 'build', 'target', '.venv', 'venv', '__pycache__', '.next', '.cache', 'coverage'],
      budgetMs,
    });
  }
  return preserveDirtyWorktree(target.targetUncertain ? directory : target.dir, {
    maxBytes: preserveMaxBytesFromEnv(process.env.OMC_PRESERVE_MAX_BYTES),
    cleanArgs: cleanLabel && target.gitArgs ? target.gitArgs : undefined,
    targetUncertain: target.targetUncertain,
    budgetMs,
  });
}

const STASH_SELECTOR = /^stash@\{\d+\}$/;

// The refs of every stash entry, for a drop or a clear: a drop removes the entry it names, and the entries after it shift, so a second drop in
// the same line can remove another entry (git stash drop && git stash drop). The selector of a drop must be read as written; null when it is not,
// or when the entries cannot be listed.
function stashRefsOf(target) {
  if (target.targetUncertain) return null;
  const args = target.gitArgs ?? [];
  if (args[0] !== 'clear') {
    const word = args.slice(1).find((arg) => !arg.startsWith('-')) ?? 'stash@{0}';
    const selector = /^\d+$/.test(word) ? `stash@{${word}}` : word;
    if (!STASH_SELECTOR.test(selector)) return null;
  }
  const selectors = stashSelectors(target.dir);
  return selectors === null ? null : Object.fromEntries(selectors.map((selector) => [selector, selector]));
}

// The branch that git branch -f, -M or -C overwrites: the first word that is not an option, or with -M or -C (which take two names, old and
// new) the second. Null when the command names no branch.
// Whether a word of git branch moves or copies a branch: -m, -M, -c or -C in a short cluster, or --move, --copy and their prefixes. A -u takes the
// rest of its cluster as the upstream, so the letters after it are not read.
function isBranchMoveOption(arg) {
  if (arg.startsWith('--')) return arg.length > 2 && ('--move'.startsWith(arg) || '--copy'.startsWith(arg));
  return /^-[^-]+$/.test(arg) && /[mMcC]/.test(arg.split('u')[0]);
}

// The index in args of the branch that git branch -f, -M or -C overwrites (the new name of a move), -1 when args name no branch.
function overwrittenBranchIndex(args) {
  const words = args ?? [];
  const names = [];
  for (let index = 0; index < words.length; index += 1) {
    const arg = words[index];
    if (arg === '--') continue;
    if (!arg.startsWith('-')) names.push(index);
    else if (branchValueFollows(arg)) index += 1; // the value is the next word, not a branch name
  }
  if (names.length === 0) return -1;
  const moves = words.some(isBranchMoveOption);
  return moves && names.length >= 2 ? names[1] : names[0];
}

// Whether the option word of git branch takes its value as the next word: -u or -fu (the upstream), --set-upstream-to, --format, --sort.
function branchValueFollows(arg) {
  return ['-u', '--set-upstream-to', '--format', '--sort'].includes(arg) || /^-[^-]*u$/.test(arg);
}

function overwrittenBranch(args) {
  const at = overwrittenBranchIndex(args);
  return at === -1 ? null : args[at];
}

// The branch names of the repository at dir, listed by one git call for the reading (kept in its budget); null when git cannot list them.
function branchNamesOf(dir) {
  const key = JSON.stringify(['branch-names', dir]);
  let names = activeBudget.branches.get(key);
  if (names === undefined) {
    checkTime();
    names = listBranchNames(dir);
    activeBudget.branches.set(key, names);
  }
  return names;
}

function listBranchNames(dir) {
  const result = spawnSync('git', ['-C', dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/'], { encoding: 'utf8', timeout: BOUNDED_GIT_TIMEOUT_MS, windowsHide: true });
  if (result.error || result.status !== 0) return null;
  return new Set(result.stdout.split('\n').filter((line) => line.startsWith('refs/heads/')).map((line) => line.slice('refs/heads/'.length)));
}

// Whether refs/heads/<name> exists in the repository at dir: one listing answers for every name of the reading. A name the listing lacks is absent,
// unless a listed name differs from it only in case (a case-insensitive file system may find that one): git rev-parse decides then.
function branchPresenceOf(dir, name) {
  const names = branchNamesOf(dir);
  if (names !== null && names.has(name)) return 'present';
  if (names !== null && ![...names].some((listed) => listed.toLowerCase() === name.toLowerCase())) return 'absent';
  return branchPresence(dir, name);
}

// Whether git branch -f, -M or -C can overwrite a branch of the target: false only when git says the branch it names does not exist.
// The answer is kept for each directory and name in the budget of the reading, so a line that overwrites one branch many times runs git once.
function branchMayExist(target) {
  const name = overwrittenBranch(target.gitArgs);
  if (name === null || target.targetUncertain || !LITERAL_PATH.test(name)) return true;
  const key = JSON.stringify([target.dir, name]);
  let presence = activeBudget.branches.get(key);
  if (presence === undefined) {
    checkTime();
    presence = branchPresenceOf(target.dir, name);
    activeBudget.branches.set(key, presence);
  }
  return presence !== 'absent';
}

// The absolute path of the work tree that git worktree remove names (the last word after remove that is not an option), or null when that word is
// not read as written or the directory of the command is not known. git names a work tree by its full path or by the end of its path (feature for
// ../wt/feature): the work tree git lists for that name is the one copied, and the word as written is copied when git lists none or several.
function worktreePathOf(target) {
  const words = (target.gitArgs ?? []).slice(1).filter((arg) => arg !== '--' && !arg.startsWith('-'));
  const word = words.at(-1);
  if (word === undefined || target.targetUncertain || !LITERAL_PATH.test(word)) return null;
  return removedWorktree(target.dir, word);
}

// The work tree that git worktree remove names by word, in the directory dir: the work tree git lists for it (namedWorktree), else the path the word
// names as it stands, resolved against dir. A word that is not a literal path is not looked up.
function removedWorktree(dir, word) {
  const written = resolve(dir, word);
  return LITERAL_PATH.test(word) ? (namedWorktree(listedWorktrees(dir), written, word) ?? written) : written;
}

// The paths of the work trees of the repository at dir, as git worktree list --porcelain prints them; null when git cannot list them.
function listedWorktrees(dir) {
  const result = spawnSync('git', ['-C', dir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: BOUNDED_GIT_TIMEOUT_MS, windowsHide: true });
  if (result.status !== 0) return null;
  return result.stdout.split('\n').filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
}

// The listed work tree that git worktree remove names: the one at the full path written (resolved against the directory of the command), else the
// only one whose path ends with the word on whole path segments. Null when git lists none, or when none or several match.
function namedWorktree(listed, written, word) {
  if (listed === null) return null;
  if (listed.includes(written)) return written;
  const suffixed = listed.filter((path) => path.endsWith(`/${word}`));
  return suffixed.length === 1 ? suffixed[0] : null;
}

/**
 * The mode of OMC_GIT_GUARDRAILS: 'on' (1) blocks every destructive command, 'off' (0) lets them run, and any other value,
 * unset included, blocks only in an unattended run. Pure: starts no process.
 */
function guardModeOf(value) {
  if (value === '1') return 'on';
  return value === '0' ? 'off' : 'unattended';
}

// The shared checkout guard (scripts/lib/shared-checkout-guard.mjs) is opt-in and independent of OMC_GIT_GUARDRAILS. This is the same rule as its
// sharedCheckoutGuardOn, read here so that a hook without the switch does not load the module.
const sharedGuardRequested = () => process.env.OMC_SHARED_CHECKOUT_GUARD === '1';

// The branch names of git switch and git checkout options that take a value as the next word.
const BRANCH_VALUE_OPTIONS = new Set(['--conflict']);
// The options of git rebase that take a value as the next word, as the branch change of a rebase reads them (the -C of rebase is glued to its value).
const REBASE_BRANCH_VALUE_OPTIONS = new Set(['--onto', '-s', '--strategy', '-X', '--strategy-option', '-x', '--exec', '--empty', '--whitespace']);
const SYMBOLIC_REF_VALUE_OPTIONS = new Set(['-m']);
// The long options of git switch and git checkout that create a branch or detach HEAD: the branch they move is not one that exists. --create=NAME is the same option.
const CREATE_LONGS = new Set(['--create', '--force-create', '--orphan', '--detach']);
// The short options that create a branch, by command: git switch -c and -C, git checkout -b and -B, and -d (detach). A letter in a cluster counts wherever it stands,
// as git reads it: -qb, -bnowa and -cnowa create a branch, since the value of -b or -c is the rest of the word.
const CREATE_LETTERS = { switch: 'cCd', checkout: 'bBd' };
// An alias name git reads (a plain word). Other names are not looked up with git config.
const ALIAS_NAME = /^[A-Za-z][\w-]*$/;
const ALIAS_CONFIG_LIMIT_MS = 1_000;

// Whether the options of git switch or git checkout (the words before --) create or detach a branch: a create long option, with or without =NAME, or
// a create letter in a short cluster (CREATE_LETTERS).
function createsBranch(subcommand, args) {
  const letters = CREATE_LETTERS[subcommand];
  for (const arg of args) {
    if (arg === '--') return false;
    if (arg.startsWith('--')) {
      if (CREATE_LONGS.has(arg.split('=')[0])) return true;
    } else if (/^-[^-]/.test(arg) && [...arg.slice(1)].some((letter) => letters.includes(letter))) return true;
  }
  return false;
}

// The operands of git arguments: the words that are not options. A bare - (the previous branch) is one, and so is every word after --. A value option
// (valueOptions, BRANCH_VALUE_OPTIONS by default) takes the word after it.
function operandsOf(args, valueOptions = BRANCH_VALUE_OPTIONS) {
  const operands = [];
  let literal = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!literal && arg === '--') literal = true;
    else if (literal || arg === '-' || !arg.startsWith('-')) operands.push(arg);
    else if (valueOptions.has(arg)) index += 1;
  }
  return operands;
}

// The branch a git switch or git checkout moves: { ref } with the branch it names (null when it creates or detaches one), or null when the command
// moves no branch (a file restore, a patch, no operand).
function branchChangeOf(subcommand, args) {
  if (createsBranch(subcommand, args)) return { ref: null };
  if (subcommand === 'switch') {
    const [ref] = operandsOf(args);
    return ref === undefined ? null : { ref };
  }
  // checkout -p and a checkout with a word after -- restore files: HEAD does not move.
  if (args.includes('-p') || args.includes('--patch')) return null;
  const dashes = args.indexOf('--');
  if (dashes !== -1 && dashes < args.length - 1) return null;
  const operands = operandsOf(args);
  return operands.length === 1 ? { ref: operands[0] } : null;
}

// The change one git command makes, as {kind, dir, ref, path} (see CheckoutChange in scripts/lib/shared-checkout-guard.d.mts), or null. The words
// are the command as it stands or as an alias expands it.
function checkoutChangeOf(words, dir) {
  const invocation = gitInvocation(words);
  if (!invocation || invocation.label || invocation.subcommand === undefined) return null;
  const { subcommand, args } = invocation;
  if (subcommand === 'switch' || subcommand === 'checkout') {
    const change = branchChangeOf(subcommand, args);
    return change === null ? null : { kind: 'switch', dir, ref: change.ref, path: null };
  }
  if (subcommand === 'worktree') {
    const at = args.findIndex((arg) => !arg.startsWith('-'));
    if (at === -1 || args[at] !== 'remove') return null;
    const [path] = operandsOf(args.slice(at + 1));
    return path === undefined ? null : { kind: 'remove', dir, ref: null, path: removedWorktree(dir, path) };
  }
  // git rebase <upstream> <branch> checks out <branch> before it rebases it. A rebase with one operand (or --onto with one operand) moves no branch.
  if (subcommand === 'rebase') {
    const operands = operandsOf(args, REBASE_BRANCH_VALUE_OPTIONS);
    return operands.length >= 2 ? { kind: 'switch', dir, ref: operands[1], path: null } : null;
  }
  // git stash branch <name> creates the branch and checks it out.
  if (subcommand === 'stash') return args[0] === 'branch' ? { kind: 'switch', dir, ref: null, path: null } : null;
  // git symbolic-ref HEAD refs/heads/<name> makes HEAD name another branch. A read of HEAD, or a delete, moves nothing.
  if (subcommand === 'symbolic-ref') {
    const operands = operandsOf(args, SYMBOLIC_REF_VALUE_OPTIONS);
    if (operands.length !== 2 || operands[0] !== 'HEAD' || args.includes('-d') || args.includes('--delete')) return null;
    return { kind: 'switch', dir, ref: operands[1].replace(/^refs\/heads\//, ''), path: null };
  }
  return null;
}

// The words of the alias a git config names, split as git splits them. Null when git cannot answer in time, the alias is not set, or its value is a
// shell text (a leading !), which is not read.
function configAliasWords(name, dir) {
  const result = spawnSync('git', ['config', '--get', `alias.${name}`], { cwd: dir, encoding: 'utf8', timeout: ALIAS_CONFIG_LIMIT_MS, windowsHide: true });
  if (result.error || result.status !== 0) return null;
  const value = String(result.stdout).replace(/\r?\n$/, '');
  return value.startsWith('!') ? null : splitAliasValue(value);
}

// The branch changes and worktree removals of a command text, each with the checkout it touches: [{kind, dir, ref, path}] (see checkoutChangeOf).
// The text is read as deliveryTargets reads it: each simple command at the directory the shell is in when it runs (topLevelSegments), its git
// directory (destructiveTarget), and the command of an alias it names. A git command with an uncertain directory, a git command under a wrapper that
// changes the directory, and a shell text are not read. A gh pr checkout changes the branch of its directory. Throws when the reading runs past its
// time budget; the caller then lets the command pass.
export function checkoutChanges(command, cwd) {
  const found = [];
  const previousBudget = activeBudget;
  activeBudget = commandBudget(command);
  try {
    const segments = topLevelSegments(command, cwd);
    if (segments === null) return found;
    const assigned = assignedValues(segments.map((segment) => segment.words));
    for (const { words, before } of segments) {
      if (ghPrAction(words) === 'checkout') {
        if (!before.uncertain && !chdirWrapped(words)) found.push({ kind: 'switch', dir: before.dir, ref: null, path: null });
        continue;
      }
      if (commandStart(words)?.executable !== 'git') continue;
      const target = destructiveTarget('checkout change', words, before);
      if (target.targetUncertain || chdirWrapped(words)) continue;
      let candidates = expandGitAliases(words, ownAssigned(words, assigned));
      // A subcommand that is no builtin may be an alias of the repository's config, which expandGitAliases does not read.
      const invocation = gitInvocation(words);
      if (candidates.length === 1 && invocation?.subcommand !== undefined && !invocation.xargs && !runsBeforeAlias(invocation.subcommand) && ALIAS_NAME.test(invocation.subcommand)) {
        const aliased = configAliasWords(invocation.subcommand, target.dir);
        if (aliased !== null) candidates = [words, spliceWords(words, invocation.index, aliased)];
      }
      for (const candidate of candidates) {
        const change = checkoutChangeOf(candidate, target.dir);
        if (change !== null) found.push(change);
      }
    }
    return found;
  } finally {
    activeBudget = previousBudget;
  }
}

// The refusal of the shared checkout guard for one command of a call, or null to let it through. A text the guard cannot read, a budget limit and any
// error let the command through.
async function sharedCheckoutRefusalOf(command, payload) {
  try {
    const text = payload.tool_name === 'PowerShell' ? normalizePowerShell(command) : command;
    if (!/\b(?:git|gh)\b/.test(text)) return null;
    const directory = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    const changes = checkoutChanges(text, directory);
    if (changes.length === 0) return null;
    const { sharedCheckoutRefusal } = await import('./lib/shared-checkout-guard.mjs');
    return await sharedCheckoutRefusal({ changes, sessionId: payload.session_id, directory, env: process.env });
  } catch {
    return null;
  }
}

// The verdict on the commands of a hook input: { deny } with the text that refuses the first refused command, { note } with the
// context line of the snapshot that the calls leave, or null. The hook below prints it. A Bash or PowerShell call has one command; a sandbox call
// (sandbox_run, sandbox_batch of this server) has its bash runs, each judged by the rules of a Bash call, in order. The shared checkout refusal of
// a command comes after the rules above: their refusal wins.
export async function guardrailsVerdict(payload) {
  const guard = guardModeOf(process.env.OMC_GIT_GUARDRAILS);
  const preserve = preserveModeFromEnv(process.env.OMC_PRESERVE_DIRTY);
  const prFlowRequested = process.env.OMC_TEAM_PR_FLOW === '1';
  const rulesOn = !(guard === 'off' && preserve === 'off' && !prFlowRequested);
  const sharedGuard = sharedGuardRequested();
  if (!rulesOn && !sharedGuard) return null;

  const notes = [];
  for (const command of commandsFromPayload(payload)) {
    const verdict = rulesOn ? await commandVerdict(command, payload, guard, preserve) : null;
    if (verdict?.deny) return verdict;
    if (sharedGuard) {
      const refusal = await sharedCheckoutRefusalOf(command, payload);
      if (refusal !== null) return { deny: `${refusal}\n` };
    }
    if (verdict?.note) notes.push(verdict.note);
  }
  return notes.length > 0 ? { note: notes.join('\n') } : null;
}

// The label refused for a PowerShell evaluator run whose text the guard does not read (-EncodedCommand, a non-literal text).
const EVALUATED_UNREAD_LABEL = 'a PowerShell text the guard cannot read';
const EVALUATED_DEPTH = 8;

// The targets of the destructive commands that evaluator runs start (see evaluatedTexts). Each text is read as a command, and a text that
// runs another evaluator is read the same way, up to EVALUATED_DEPTH. Each target goes to add as it is found, so a limit that ends the reading
// keeps the targets read before it (commandVerdict).
function evaluatedTargets(command, directory, add, depth = 0) {
  for (const run of evaluatedTexts(command, directory, checkTime)) {
    if (run.kind === 'unread' || depth >= EVALUATED_DEPTH) {
      add({ label: EVALUATED_UNREAD_LABEL, dir: directory, gitArgs: null, targetUncertain: true });
      continue;
    }
    const dir = run.dir ?? directory;
    const text = run.shell === 'powershell' ? normalizePowerShell(run.text) : run.text;
    // The targets of a text whose directory is unknown are uncertain, and so are those of the texts it runs.
    const keep = run.dir === null ? (target) => add({ ...target, targetUncertain: true }) : add;
    const targets = destructiveCommandTargets(text, dir);
    if (targets.length === 0) evaluatedTargets(run.text, dir, keep, depth + 1);
    else targets.forEach(keep);
  }
}

// The verdict on one command of a hook input (see guardrailsVerdict).
async function commandVerdict(command, payload, guard, preserve) {
  // Blocking requires both a destructive command and an active guard. The
  // command parse is pure and cheap; the mode lookup reads state and runs git,
  // so only pay for it when the command could actually be blocked (#4221).
  const data = payload && typeof payload === 'object' ? payload : {};
  const directory = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  const isPowerShell = data.tool_name === 'PowerShell';
  // The team PR flow is enforced for workers whatever OMC_GIT_GUARDRAILS says.
  activePrFlow = null;
  // git branch -f, -M and -C refuse only when the branch they overwrite exists or cannot be checked: a new name loses nothing.
  // Every target a reading found, before refusable drops the ones it does not refuse. A check that runs past the limit throws out of refusable, so
  // the targets read before it are kept from here (see the catch below).
  const read = [];
  const refusable = (found) => {
    read.push(...found);
    return found.filter((target) => target.label !== LABELS.branchOverwrite || branchMayExist(target));
  };
  let targets;
  const prFlow = prFlowContext(process.env, directory);
  let prFlowRead = prFlow === null;
  // Every reading of the command ends at one deadline.
  const previousBudget = activeBudget;
  activeBudget = freshBudget();
  try {
    const shellCommand = isPowerShell ? normalizePowerShell(command) : command;
    if (prFlow) {
      const reason = prFlowViolation(shellCommand, prFlow, checkTime);
      if (reason) return { deny: `${prFlowMessage(reason)}\n` };
      prFlowRead = true;
      activePrFlow = prFlow;
    }
    targets = refusable(destructiveCommandTargets(shellCommand, directory));
    // The hook cannot know the native binding mode. Inspect both forms:
    // legacy drops empty arguments, while modern PowerShell preserves them.
    if (targets.length === 0 && isPowerShell && /''|""/.test(shellCommand)) {
      const legacy = normalizePowerShell(command, 0, false, true);
      if (legacy !== shellCommand) targets = refusable(destructiveCommandTargets(legacy, directory));
    }
    // A text that a PowerShell evaluator runs (Invoke-Expression, pwsh -Command, cmd /c, Start-Process) is read as a command of its own.
    if (isPowerShell) {
      // The targets are added in the finally, so a limit that ends the evaluator reading keeps the ones read before it.
      const evaluated = [];
      try {
        evaluatedTargets(command, directory, (target) => evaluated.push(target));
      } finally {
        targets.push(...refusable(evaluated));
      }
    }
  } catch (error) {
    if (!(error instanceof RangeError && [TOO_DEEP_LABEL, TOO_SLOW_LABEL].includes(error.message))) throw error;
    // The PR flow is enforced whatever the guard mode is, so a text it could not read is refused here.
    if (!prFlowRead) return { deny: `${prFlowMessage(error.message)}\n` };
    // The targets read before the limit stay after its label, which the message names first. A branch overwrite whose check the limit stopped stays too:
    // it may exist, so it is refused as it would be without the limit. The label is added once, as a PowerShell evaluator may have hit the same limit.
    targets = read.some((target) => target.label === error.message) ? read : [{ label: error.message, dir: directory, gitArgs: null, targetUncertain: true }, ...read];
  } finally {
    activeBudget = previousBudget;
  }
  if (targets.length === 0) return null;
  const { label } = targets[0];

  let activeMode = null;
  if (guard === 'on') activeMode = 'explicit';
  else if (guard === 'unattended') {
    const sessionId = typeof data.session_id === 'string' ? data.session_id : undefined;
    activeMode = await activeUnattendedMode(directory, sessionId);
  }
  // The verdict is taken before any snapshot: a refused command makes no copy of the worktree.
  if (activeMode !== null && guard !== 'off') {
    return { deny: `${guardMessage(label, activeMode === 'explicit' ? null : activeMode)}\n` };
  }
  // A push and a hook-bypass commit are never snapshotted: neither discards work. Every other destructive command of the line keeps its own copy.
  const deadline = Math.min(Date.now() + LINE_BUDGET_MS, hookDeadline);
  const snapshotted = targets.filter((target) => target.label !== LABELS.push && !HOOK_LABELS.has(target.label));
  const snapshots = preserve === 'off' ? [] : snapshotted.map((target) => snapshotTarget(target, directory, target.label === LABELS.clean, deadline));
  // The refusal names the target whose copy is incomplete, not the first target of the line (a push is never copied).
  const failed = snapshots.findIndex((snapshot) => !snapshot.snapshotComplete);
  if (preserve === 'require' && failed !== -1) {
    return {
      deny: `Git guardrail: blocked "${snapshotted[failed].label}" because its snapshot of the dirty worktree is incomplete (${snapshots[failed].incompleteReasons.join(', ')}). Free the space or the time, or run it without OMC_PRESERVE_DIRTY=require.\n`,
    };
  }
  // Two targets of one copy share its note: the same text is written once.
  const notes = [...new Set(snapshots.filter((snapshot) => snapshot.path || !snapshot.snapshotComplete).map((snapshot) => preservedNote(snapshot)))];
  return notes.length > 0 ? { note: notes.join('\n') } : null;
}

async function main() {
  // With the guard off and no snapshot, the hook exits before it reads its input.
  if (guardModeOf(process.env.OMC_GIT_GUARDRAILS) === 'off' && preserveModeFromEnv(process.env.OMC_PRESERVE_DIRTY) === 'off' && process.env.OMC_TEAM_PR_FLOW !== '1' && !sharedGuardRequested()) {
    process.exit(0);
  }

  const runnerDeadline = Number(process.env.OMC_HOOK_DEADLINE_MS);
  if (runnerDeadline > 0) hookDeadline = runnerDeadline - ANSWER_MS;
  const raw = await readStdin(3000);
  let payload = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }
  const verdict = await guardrailsVerdict(payload);
  if (verdict?.deny) {
    process.stderr.write(verdict.deny);
    process.exit(2);
  }
  if (verdict?.note) {
    process.stdout.write(
      `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: verdict.note } })}\n`,
    );
  }
  process.exit(0);
}

function preservedNote(snapshot) {
  const reasons = snapshot.incompleteReasons.join(', ');
  // When the target is unknown, no copy of the command's target exists: a copy of another directory is not the target, and the note says so.
  if (snapshot.incompleteReasons.includes('target-unknown')) {
    return snapshot.path
      ? `The target of the command was not preserved (${reasons}). The copy at ${snapshot.path} does not hold the target.`
      : `The target of the command was not preserved (${reasons}).`;
  }
  if (!snapshot.path) return `Dirty worktree not preserved (${reasons}).`;
  const ref = snapshot.stashRef ? ` (stash ref ${snapshot.stashRef})` : '';
  const shown = snapshot.skipped?.slice(0, 5) ?? [];
  const more = (snapshot.skipped?.length ?? 0) - shown.length;
  const skipped = shown.length
    ? ` Ignored directories not copied: ${shown.join(', ')}${more > 0 ? ` and ${more} more (the full list is the skipped field of manifest.json)` : ''}.`
    : '';
  const note = `Dirty worktree preserved at ${snapshot.path}${ref}.${skipped}`;
  if (snapshot.snapshotComplete) return note;
  const ignoredNote = snapshot.incompleteReasons.includes('ignored-omitted') ? ' The copy of ignored files is incomplete.' : '';
  return `${note} The copy is incomplete (${reasons}): it does not hold all of the dirty worktree.${ignoredNote}`;
}

// Entry-point check: importing this module (the delivery check reads commandLabels) must not run the guard or read stdin.
function isEntryPoint() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) await main();
