#!/usr/bin/env node

/**
 * Auto lint and test with a fix report (hooks/hooks.json: PostToolUse Write|Edit|MultiEdit, and Stop with the `stop` argument).
 *
 * It runs for the files of a repository with an entry in autoCheck.repos (saved by /omc-setup). OMC_AUTO_CHECK=0 turns it off:
 * the hook then exits at once and starts no child process.
 *
 * PostToolUse: runs the lint command of the edited file's extension (the lint entry or preset of the repository's autoCheck entry,
 * see auto-check-config.mjs).
 * A failure gives additionalContext with the last 40 lines of its output and a request to fix them. After maxFixRounds failures
 * of one file a single note says the fix rounds stop there; a passing run clears the count. Without a lint command the syntax
 * report of scripts/lib/syntax-context.mjs is given instead.
 *
 * When the formatter of scripts/post-tool-formatter.mjs is on, the edited file is formatted here first, before the lint reads it.
 * The formatter hook stays silent for these files, because the hooks of one event run in parallel.
 *
 * The fix loop follows the idea of aider's linting docs (Apache-2.0); the code is written here.
 */

import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { basename, dirname, extname, join, relative, resolve } from 'path';
import { fileURLToPath } from 'url';
import { atomicWriteFileSync } from './lib/atomic-write.mjs';
import { appendRegularFile } from './lib/regular-file.mjs';
import { readStdin } from './lib/stdin.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import {
  detectAutoCheck,
  hasAutoCheckEntries,
  hasLegacyAutoCheck,
  LINT_TIMEOUT_MS,
  lintArgvFor,
  readAutoCheckConfig,
  repoOf,
  repoOfFile,
  saveAutoCheckEntry,
  spawnSpecFor,
  stopBudgetMs,
} from './lib/auto-check-config.mjs';
import { formatAfterEdit, loadFormatterSetting } from './lib/formatter.mjs';
import { isAuthenticationError, isContextLimitStop, isUserAbort } from './lib/stop-reasons.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './lib/state-root.mjs';

const LINT_OUTPUT_LINES = 40;
const CONTEXT_BYTES = 1800;
const TEST_OUTPUT_LINES = 60;
const TEST_REASON_BYTES = 6000;
// An edit of one of these files does not make the Stop run the tests: a documentation change has no test to pass. A .txt file
// counts only by a known document name, and a file under a tests directory never counts.
const DOC_EXTENSIONS = new Set(['.md', '.rst', '.adoc']);
const DOC_TXT_NAMES = new Set(['license.txt', 'readme.txt', 'changelog.txt', 'notice.txt', 'authors.txt', 'contributing.txt', 'copying.txt', 'history.txt', 'news.txt']);
const TEST_DIR = /^(tests?|__tests__|specs?)$/i;
// One Stop runs the test commands of all its repositories within this budget: hooks/hooks.json gives Stop 130 s, the rest is left for
// the state writes and the output. OMC_AUTO_CHECK_STOP_BUDGET_MS shortens it (kept between 1 s and the 115 s maximum, see stopBudgetMs).
// The first test of a Stop starts with the whole budget; a later one starts only with MIN_TEST_MS left.
const STOP_BUDGET_MS = stopBudgetMs(process.env.OMC_AUTO_CHECK_STOP_BUDGET_MS);
const MIN_TEST_MS = 1_000;

// `root` is the repository of `file`; the test directories are looked up below it.
function isDocFile(file, root) {
  if (relative(root, file).split(/[\\/]/).slice(0, -1).some(part => TEST_DIR.test(part))) return false;
  const name = basename(file).toLowerCase();
  if (name.endsWith('.txt')) return DOC_TXT_NAMES.has(name);
  return DOC_EXTENSIONS.has(extname(name));
}
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

function emit(output) {
  console.log(JSON.stringify(output));
}

function emitContinue() {
  emit({ continue: true, suppressOutput: true });
}

// The non-empty parts are joined into one PostToolUse context; with no part the hook continues silently. The caller keeps the
// total within CONTEXT_BYTES.
function emitNotes(parts) {
  const text = parts.filter(Boolean).join('\n');
  if (text === '') return emitContinue();
  emit({ continue: true, hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } });
}

// The text is cut at a byte count; a character cut in two is written as the replacement character.
function boundedBytes(text, bytes) {
  const buffer = Buffer.from(text, 'utf-8');
  return buffer.length <= bytes ? text : `${buffer.subarray(0, bytes).toString('utf-8')} ...`;
}

// The output is cut from its start, so the last lines (the summary and the failing names) survive.
function tailBytes(output, bytes) {
  const buffer = Buffer.from(output, 'utf-8');
  if (buffer.length <= bytes) return output;
  const kept = Math.max(0, bytes - Buffer.byteLength('... ', 'utf-8'));
  return `... ${buffer.subarray(buffer.length - kept).toString('utf-8')}`;
}

// The header stays whole; the output after it is the newest part that fits the byte count.
function headedOutput(header, output, bytes) {
  const room = bytes - Buffer.byteLength(header, 'utf-8') - 1;
  return `${header}\n${tailBytes(output, Math.max(0, room))}`;
}

function lastLines(text, count) {
  return text.replace(/\s+$/, '').split('\n').slice(-count).join('\n');
}

// Runs an argv without a shell. A command that is not installed or runs out of time is a tool problem: `unavailable` is set
// and the check is not a failure. A command that exits non-zero has failed.
function runArgv(argv, cwd, timeout) {
  const spec = spawnSpecFor(argv);
  if (spec.missing) return { unavailable: true, output: `command not found: ${spec.missing}` };
  if (spec.refused) return { unavailable: true, output: spec.refused };
  // SIGTERM can be ignored, so a command that does not stop at its limit is killed. Only the command itself: its descendants are not.
  const result = spawnSync(spec.command, spec.args, {
    cwd,
    encoding: 'utf-8',
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
  if (result.error?.code === 'ENOENT') return { unavailable: true, output: `command not found: ${argv[0]}` };
  if (result.error?.code === 'ETIMEDOUT') return { unavailable: true, timedOut: true, output: `timed out after ${timeout} ms: ${argv[0]}` };
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.error) return { failed: true, output: `${output}\n${result.error.message}` };
  return { failed: result.status !== 0, output };
}

function readState(path) {
  let parsed = {};
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8')) ?? {};
  } catch {
    // No state yet, or an unreadable file: start from an empty state.
  }
  return {
    files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
    dirty: parsed.dirty && typeof parsed.dirty === 'object' ? parsed.dirty : {},
    testFailures: parsed.testFailures && typeof parsed.testFailures === 'object' ? parsed.testFailures : {},
    noted: parsed.noted && typeof parsed.noted === 'object' ? parsed.noted : {},
    deferred: parsed.deferred && typeof parsed.deferred === 'object' ? parsed.deferred : {},
  };
}

// A tool that cannot start, or a preset whose tool the project lacks, is noted once per session under its key; the note carries
// no fix round and no Stop block.
function toolNote(state, key, text) {
  if (state.noted[key]) return '';
  state.noted[key] = true;
  return `[AUTO CHECK] ${text}`;
}

// A code edit marks its tree dirty, and starts afresh the count of Stops in which it may lose its test time.
function markDirty(state, root, key) {
  state.dirty[root] = key;
  delete state.deferred[root];
}

function writeState(path, state) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    atomicWriteFileSync(path, JSON.stringify(state));
  } catch {
    // The state is best effort: a lost count only makes the next round a fresh one.
  }
}

async function stateFileFor(cwd, sessionId) {
  const { writePath } = await resolveSessionStatePathsForHook(cwd, 'auto-check', sessionId, { fileName: 'auto-check.json' });
  return writePath;
}

// The formatter of scripts/post-tool-formatter.mjs, run in this process. Returns the formatter name when it changed the file.
async function formatEdited(cwd, file) {
  // The same switch and config as the formatter note of post-tool-formatter.mjs: OMC_FORMATTER=1, then the user config.
  if (process.env.OMC_FORMATTER !== '1') return null;
  const config = await loadFormatterSetting(cwd);
  if (config === false) return null;
  const result = await formatAfterEdit({ filePath: file, cwd, config });
  if (result.errors.length > 0) await logFormatterErrors(cwd, file, result.errors);
  return result.changed ? result.formatter : null;
}

async function logFormatterErrors(cwd, file, errors) {
  try {
    const stateDir = join(await resolveOmcStateRoot(cwd), 'state');
    mkdirSync(stateDir, { recursive: true });
    const ts = new Date().toISOString();
    const lines = errors.map(error => `${JSON.stringify({ ts, file: String(file).slice(0, 300), error })}\n`);
    appendRegularFile(join(stateDir, 'formatter.log'), lines.join(''));
  } catch {
    // Logging never breaks the hook.
  }
}

// The syntax report of `file`, cut to `bytes`; null when the file has no parse error or the report cannot be made.
async function syntaxPart(file, cwd, bytes) {
  const { syntaxReport } = await import('./lib/syntax-context.mjs');
  const report = await syntaxReport(file, { pluginRoot: process.env.CLAUDE_PLUGIN_ROOT || join(SCRIPT_DIR, '..'), cwd }).catch(() => null);
  return report && boundedBytes(report, bytes);
}

async function postToolUse(data) {
  const toolInput = data.tool_input || data.toolInput || {};
  const rawPath = toolInput.file_path || toolInput.filePath;
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return emitContinue();

  const cwd = data.cwd || process.cwd();
  const file = resolve(cwd, rawPath);
  const name = relative(cwd, file) || file;
  const repo = repoOfFile(file, cwd);
  const config = repo ? readAutoCheckConfig(repo.key) : null;
  // A file of a repository without an entry is not checked: nothing runs. Settings outside `repos` (the release before the entries) get one note per session.
  if (!config) {
    if (!hasLegacyAutoCheck()) return emitContinue();
    const statePath = await stateFileFor(cwd, data.session_id || data.sessionId || '');
    const state = readState(statePath);
    const note = toolNote(state, 'legacy-global', 'the autoCheck settings at the top of the user config are no longer read, so this file is not checked. Run /omc-setup in this repository to save its commands as an autoCheck.repos entry; this note is shown once per session.');
    writeState(statePath, state);
    return emitNotes([note]);
  }
  const { root, key } = repo;
  const docOnly = isDocFile(file, root);
  const formatter = await formatEdited(cwd, file);
  const formatNote = formatter ? `[AUTO CHECK] ${name} was formatted by ${formatter}. Read it before an edit that depends on its contents.` : '';
  const statePath = await stateFileFor(cwd, data.session_id || data.sessionId || '');

  // The lint command runs before the state is read: it can take LINT_TIMEOUT_MS, and a concurrent hook may write the state meanwhile.
  const command = lintArgvFor(config, file, root);
  if (command?.skip) {
    const state = readState(statePath);
    if (!docOnly) markDirty(state, root, key);
    const note = toolNote(state, `lint:${command.argv[0]}`, `${command.skip}: the lint step does not run here; this note is shown once per session.`);
    writeState(statePath, state);
    // Without a lint step the syntax report is the only check of the file, so it follows the note.
    const budget = Math.max(0, CONTEXT_BYTES - Buffer.byteLength(`${formatNote}${note}`, 'utf-8') - 2);
    return emitNotes([formatNote, note, await syntaxPart(file, cwd, budget)]);
  }
  const lint = command ? runArgv(command.argv, command.cwd, LINT_TIMEOUT_MS) : null;
  const state = readState(statePath);
  if (!docOnly) markDirty(state, root, key);

  if (!lint) {
    writeState(statePath, state);
    return emitNotes([formatNote, await syntaxPart(file, cwd, CONTEXT_BYTES)]);
  }

  if (lint.unavailable) {
    // A timeout has no result, so it is reported on every edit; a command that cannot start is noted once per session.
    const note = lint.timedOut
      ? `[AUTO CHECK] ${lint.output}: the lint result is unknown.`
      : toolNote(state, `lint:${command.argv[0]}`, `${lint.output}: the lint command could not start; this note is shown once per session.`);
    writeState(statePath, state);
    return emitNotes([formatNote, note]);
  }
  if (!lint.failed) {
    delete state.files[file];
    writeState(statePath, state);
    return emitNotes([formatNote]);
  }

  const rounds = (state.files[file] ?? 0) + 1;
  state.files[file] = rounds;
  writeState(statePath, state);
  if (rounds > config.maxFixRounds + 1) return emitNotes([formatNote]);
  if (rounds === config.maxFixRounds + 1) {
    return emitNotes([formatNote, `[AUTO CHECK] ${name} still fails lint after ${config.maxFixRounds} fix rounds; the fix rounds stop here, report the remaining problems.`]);
  }
  const header = `[AUTO CHECK] Lint failed for ${name} (fix round ${rounds} of ${config.maxFixRounds}). Fix the problems below, then edit the file again.`;
  const budget = CONTEXT_BYTES - Buffer.byteLength(formatNote, 'utf-8') - 1;
  return emitNotes([formatNote, headedOutput(header, lastLines(lint.output, LINT_OUTPUT_LINES), budget)]);
}

// The test step on Stop: one run of autoCheck.test for each repository with a code edit since its last run, in its working tree. A
// failure blocks the Stop with the last 60 lines of output, up to maxFixRounds times in a row; a passing run clears the count. When
// every test of the Stop passed and no failure of an earlier Stop is still open, the pass counts for the discipline gate (lib/discipline.mjs).
// The repositories share one time budget, in the order of their edits. A test starts with the time left. A test that lost its time to
// the tests before it stays pending for the next Stop, once. A test cut by its own limit, or cut a second time, has an unknown result.
async function stop(data) {
  // A Stop that no hook may block passes before any state is read or written: blocking it would hold the compaction or the re-auth.
  if (isContextLimitStop(data) || isUserAbort(data) || isAuthenticationError(data)) return emitContinue();
  // No entry in the user config: nothing is ever marked dirty, so no state is read and no git process starts.
  if (!hasAutoCheckEntries()) return emitContinue();
  const deadline = Date.now() + STOP_BUDGET_MS;
  const cwd = data.cwd || process.cwd();
  const statePath = await stateFileFor(cwd, data.session_id || data.sessionId || '');
  const before = readState(statePath);
  // A tree stays pending only while `repoOf` names it again with the same root and key. A tree that is gone, moved or now another
  // repository, and a tree whose entry has no test command, has nothing to run: it leaves the dirty list.
  const pending = [];
  // A tree that leaves the list has no test result either: the passes of this Stop do not cover its edits.
  let dropped = false;
  for (const [root, key] of Object.entries(before.dirty)) {
    const now = existsSync(root) ? repoOf(root) : null;
    const config = now?.root === root && now.key === key ? readAutoCheckConfig(key) : null;
    if (config?.test) pending.push([root, key, config]);
    else {
      delete before.dirty[root];
      dropped = true;
    }
  }
  writeState(statePath, before);
  if (pending.length === 0) return emitContinue();

  const notes = [];
  let started = 0;
  // The discipline gate takes the pass of this Stop only when every test it ran passed and none was left unresolved.
  let passes = 0;
  let unresolved = dropped;
  for (const [root, key, config] of pending) {
    const left = deadline - Date.now();
    // Only the first test of a Stop has the whole budget. A later one that finds less than MIN_TEST_MS left lost its time to the tests
    // before it: it stays pending for the next Stop, once. A second loss ends with the result unknown.
    if (started > 0 && left < MIN_TEST_MS) {
      unresolved = true;
      const state = readState(statePath);
      if (state.deferred[root]) {
        delete state.dirty[root];
        delete state.deferred[root];
        notes.push(`[AUTO CHECK] The tests in ${root} did not get their time twice: the test result is unknown.`);
      } else {
        state.dirty[root] = key;
        state.deferred[root] = true;
        notes.push(`[AUTO CHECK] The tests in ${root} did not run: the time budget of this Stop is spent. They stay pending for the next Stop.`);
      }
      writeState(statePath, state);
      continue;
    }
    started += 1;
    // The tree leaves the dirty list just before its own test: an edit made meanwhile sets it again, so the next Stop runs the test.
    const marked = readState(statePath);
    const deferredBefore = marked.deferred[root] === true;
    delete marked.dirty[root];
    writeState(statePath, marked);
    const limit = Math.min(config.testTimeoutMs, left);
    // Lost to the tests before it: the limit is below the test's own full allowance, the lower of its timeout and the whole budget.
    const lost = started > 1 && limit < Math.min(config.testTimeoutMs, STOP_BUDGET_MS);
    const run = runArgv(config.test, root, limit);
    // Read again after the run: only this repository's result is written on top of the current state.
    const state = readState(statePath);
    delete state.deferred[root];
    if (run.unavailable) {
      unresolved = true;
      if (run.timedOut && lost && !deferredBefore) {
        // Cut after losing time to the tests before it: the tree waits for the next Stop, once.
        state.dirty[root] = key;
        state.deferred[root] = true;
        notes.push(`[AUTO CHECK] The tests in ${root} were cut at the time budget of this Stop; they run on the next Stop.`);
      } else if (run.timedOut) {
        notes.push(`[AUTO CHECK] The tests in ${root} ${run.output}: the test result is unknown.`);
      } else {
        const note = toolNote(state, `test:${config.test[0]}`, `${run.output}: the test command could not start; this note is shown once per session.`);
        if (note) notes.push(note);
      }
      writeState(statePath, state);
      continue;
    }
    if (!run.failed) {
      state.testFailures[root] = 0;
      writeState(statePath, state);
      passes += 1;
      continue;
    }
    unresolved = true;
    const rounds = (state.testFailures[root] ?? 0) + 1;
    state.testFailures[root] = rounds;
    if (rounds === config.maxFixRounds + 1) {
      notes.push(`[AUTO CHECK] The tests in ${root} still fail after ${config.maxFixRounds} fix rounds; the fix rounds stop here, report the remaining failures.`);
    }
    writeState(statePath, state);
    if (rounds > config.maxFixRounds) continue;
    const header = `[AUTO CHECK] The tests in ${root} fail after your last edit (fix round ${rounds} of ${config.maxFixRounds}). Fix the failures below, then stop again.`;
    emit({ decision: 'block', reason: headedOutput(header, lastLines(run.output, TEST_OUTPUT_LINES), TEST_REASON_BYTES) });
    return;
  }
  // A failure of an earlier Stop that no later pass has cleared keeps this Stop's pass from counting, so the state is read again here.
  const settled = readState(statePath);
  const openFailure = Object.values(settled.testFailures).some((rounds) => rounds > 0);
  if (passes > 0 && !unresolved && !openFailure) await countDisciplinePass(cwd, data.session_id || data.sessionId || '');
  if (notes.length > 0) emit({ continue: true, systemMessage: notes.join('\n') });
  else emitContinue();
}

// A passing test run on Stop is a check for the discipline gate, as a passing Bash check is. The counts are kept only while a mode that
// reads them is on (lib/discipline.mjs).
// Loaded only when a Stop has a pass to count, as post-tool-verifier.mjs loads its own counts lazily.
async function countDisciplinePass(cwd, sessionId) {
  const discipline = await import('./lib/discipline.mjs');
  if (!discipline.disciplineOn() && discipline.freshTestMode() === 'off') return;
  const { writePath } = await resolveSessionStatePathsForHook(cwd, discipline.DISCIPLINE_STATE_NAME, sessionId, { fileName: discipline.DISCIPLINE_STATE_FILE });
  discipline.recordDisciplinePass(writePath);
}

// The setup question (skills/omc-setup, Step 2.8) reads the suggested commands and saves the answered ones, in the working directory's repository.
function detectCommand() {
  const { root } = repoOf(process.cwd());
  process.stdout.write(`${JSON.stringify({ repo: root, ...detectAutoCheck(root) })}\n`);
}

function saveCommand() {
  try {
    const key = saveAutoCheckEntry(process.cwd(), readFileSync(0, 'utf-8'));
    process.stdout.write(`${JSON.stringify({ saved: key })}\n`);
  } catch (error) {
    process.stderr.write(`[AUTO CHECK] not saved: ${error.message}\n`);
    process.exitCode = 1;
  }
}

async function main() {
  if (process.argv[2] === 'detect') return detectCommand();
  if (process.argv[2] === 'save') return saveCommand();
  hardenWindowsExeSearch();
  if (process.env.OMC_AUTO_CHECK === '0') {
    emit({ continue: true });
    return;
  }
  try {
    const input = await readStdin();
    let data = {};
    try {
      data = JSON.parse(input);
    } catch {
      return emitContinue();
    }
    if (process.argv[2] === 'stop') await stop(data);
    else await postToolUse(data);
  } catch {
    // A failing check never blocks the edit: the hook continues.
    emitContinue();
  }
}

main();
