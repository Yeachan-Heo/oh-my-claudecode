// Shell command checks for the Bash, Monitor (with a command) and PowerShell tools (opt-in: OMC_SHELL_CHECKS=1).
//
// Without the variable no hook imports this file. With it, pre-tool-enforcer.mjs runs runShellChecks() before the
// rest of the hook, and post-tool-verifier.mjs / post-tool-use-failure.mjs run recordShellToolErrors() after the tool.
// Every entry point is fail-open: the hook catches anything thrown and carries on as without the checks.
//
// Checks (Bash; win32 means Git Bash on Windows):
//   length     win32: chars + 4 x apostrophes + 460 >= 7700 -> deny. The Bash tool wraps the command in about 460
//              characters and turns every ' into '"'"' inside eval '...'; Git Bash cuts the bash -c argument after
//              about 8190 UTF-16 units, so a longer command loses its tail (often "unexpected EOF", sometimes a
//              silently shortened here-document).
//   cr-parser  win32: in one top-level "..." a $(...) or ${...} with a CR-producing $'...' after another $(...) -> deny
//              (parser bug of bash 5.3.15 in Git for Windows 2.55.0: "unexpected EOF while looking for matching `)'")
//   syntax     all platforms: bash -n with the command on stdin; a syntax error -> deny. On win32 the text after Git Bash
//              halves backslashes is checked, and only commands longer than 200 characters (bash -n costs one MSYS2
//              process start, measured p50 about 110 ms and p95 about 500 ms there).
//   heredoc    all platforms: a here-document without its closing line (bash -n only warns and exits 0) -> deny
//   backslash  win32: a run of backslashes not directly before " -> additionalContext warning (Git Bash halves it)
//   dev-path   all platforms: a command that deletes, moves, overwrites, truncates, re-owns or recreates a path under /dev
//              -> deny; also the Write, Edit, MultiEdit and NotebookEdit tools and edit_file aimed at such a path (dev-guard.mjs)
// Checks (PowerShell, warnings only):
//   ps-ssh-dollar  ssh with \$ inside "..." (in PowerShell \$ is no escape, the expansion happens locally)
//   ps-dev-null    win32: 2>/dev/null outside quotes (write 2>$null)
//
// Logs (best effort, <state root>/state/shell-checks/, override OMC_SHELL_CHECKS_LOG_DIR): checks.jsonl has one row per
// checked command, errors.jsonl one row per tool result that shows a known shell error class. The command text is
// logged only for a denial, at most 300 characters, after masking secrets.
//
// The tokenizers are in shell-parse.mjs, which documents its token shapes so other hooks can reuse it.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkBashDevPath, checkDevFileTool, isDevFileTool } from './dev-guard.mjs';
import { tokenizeBash, tokenizePowerShell, walkBashParts, walkParts } from './shell-parse.mjs';

// The tokenizers, their walkers and MAX_NESTING are defined in shell-parse.mjs. They stay exported from this module for dev-guard.mjs and the tests that import it.
export { MAX_NESTING, tokenizeBash, tokenizePowerShell, walkBashParts, walkParts, wordText, wordValue } from './shell-parse.mjs';

export const SHELL_CHECKS_ENV = 'OMC_SHELL_CHECKS';
export const LENGTH_DENY_AT = 7700; // effective length from which a Bash command is denied on Windows
// The Bash tool runs `bash -c "source <snapshot> ... && eval '<command>' < /dev/null && pwd -P >| <cwd file>"`, every ' of the
// command becoming '"'"' (4 more characters). The wrapper measured 451-456 characters with Claude Code 2.1.318 and Git for
// Windows 2.55.0 (printf '%s' "$BASH_EXECUTION_STRING"); it grows with the snapshot and cwd file paths.
export const LENGTH_WRAPPER = 460;
export const APOSTROPHE_EXTRA = 4;
export const LENGTH_CUT_AT = 8190; // where Git Bash cuts the -c argument (measured: 8185 passes, 8195 is cut)
export const TRUNCATION_CAUSE_AT = 7500; // errors.jsonl: an unexpected EOF of a command this long (effective) counts as truncation
export const SYNTAX_TIMEOUT_MS = 1000;
// OMC_SHELL_SYNTAX_TIMEOUT_MS: limit of bash -n in the hook (100-3000 ms, default 1000). a blocked spawnSync cannot be interrupted, and
// pre-tool-enforcer may wait for Jev requests too, so the limit stays small.
export function syntaxTimeoutMs(env = process.env) {
  const value = Number(env.OMC_SHELL_SYNTAX_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 100 && value <= 3000 ? value : SYNTAX_TIMEOUT_MS;
}
// OMC_SHELL_CHECKS_LENGTH_LIMIT: effective length from which the length check denies (1000-100000, default 7700). The wrapper
// size and the cut point belong to the host, so a Claude Code or Git for Windows update may move them.
export function lengthDenyAt(env = process.env) {
  const value = Number(env.OMC_SHELL_CHECKS_LENGTH_LIMIT);
  return Number.isInteger(value) && value >= 1000 && value <= 100000 ? value : LENGTH_DENY_AT;
}
export const SYNTAX_MIN_CHARS = { win32: 200, default: 0 };
const EXCERPT_CHARS = 300;

export function shellChecksEnabled(env = process.env) {
  return env[SHELL_CHECKS_ENV] === '1';
}

// ---------------------------------------------------------------------------------------------------------------------------
// Git Bash on Windows: the command text as bash really sees it, and the parser bug of bash 5.3.15.
// ---------------------------------------------------------------------------------------------------------------------------

// Runs of backslashes: [{ index, length, beforeQuote }], one linear pass.
function backslashRuns(text) {
  const runs = [];
  let i = text.indexOf('\\');
  while (i >= 0) {
    let j = i;
    while (j < text.length && text[j] === '\\') j++;
    runs.push({ index: i, length: j - i, beforeQuote: text[j] === '"' });
    i = text.indexOf('\\', j);
  }
  return runs;
}

// Git Bash started from a Windows process halves every run of backslashes that is not directly before '"' (1->1, 2->1, 3->2,
// 4->2, 5->3; runs before '"' stay). Measured with the sentinels of tests/integration/shell-checks.test.ts.
export function gitBashHalved(command) {
  const text = String(command);
  const out = [];
  let from = 0;
  for (const run of backslashRuns(text)) {
    if (run.beforeQuote) continue;
    out.push(text.slice(from, run.index), '\\'.repeat(Math.ceil(run.length / 2)));
    from = run.index + run.length;
  }
  out.push(text.slice(from));
  return out.join('');
}

// Runs of two or more backslashes that Git Bash halves: [{ index, length }].
export function halvedBackslashRuns(command) {
  return backslashRuns(String(command)).filter((r) => r.length >= 2 && !r.beforeQuote).map(({ index, length }) => ({ index, length }));
}

// Effective length for the Git Bash cut: the -c argument the Bash tool builds (see LENGTH_WRAPPER).
export function effectiveBashLength(command) {
  const text = String(command);
  const apostrophes = text.split("'").length - 1;
  return { chars: text.length, apostrophes, effective: text.length + APOSTROPHE_EXTRA * apostrophes + LENGTH_WRAPPER };
}

// Whether the text of $'...' has an escape that produces a carriage return (13): \r, \15, \015, \x0d, \u000d, \U0000000D, \cM.
export function ansiProducesCarriageReturn(text) {
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') continue;
    const c = s[i + 1];
    let value = null;
    let skip = 1;
    if (c === 'r') value = 13;
    else if (c !== undefined && /[0-7]/.test(c)) {
      const m = /^[0-7]{1,3}/.exec(s.slice(i + 1, i + 4));
      value = parseInt(m[0], 8);
      skip = m[0].length;
    } else if (c === 'x' || c === 'u' || c === 'U') {
      const max = c === 'x' ? 2 : c === 'u' ? 4 : 8;
      const m = new RegExp(`^[0-9a-fA-F]{1,${max}}`).exec(s.slice(i + 2, i + 2 + max));
      if (m) { value = parseInt(m[0], 16); skip = 1 + m[0].length; }
    } else if (c === 'c' && s[i + 2] !== undefined) {
      value = s.charCodeAt(i + 2) & 0x1f;
      skip = 2;
    }
    if (value === 13) return true;
    i += skip;
  }
  return false;
}

// bash 5.3.15 (Git for Windows 2.55.0.windows.3) fails with "unexpected EOF while looking for matching `)'" when one top-level
// double-quoted string has, after a $(...), a later $(...) or ${...} holding a CR-producing $'...' (measured with Git for Windows 2.55.0: "$(a)
// $(b $'\r')" and "$(a) ${l%$'\r'}" fail; "$(b $'\r') $(a)", "${l%$'\r'} $(a)" and "$l ${l%$'\r'}" pass; \t \n \e pass, \015 \x0d
// \cM \u000d fail; two separate "..." pass; backticks pass; the pattern nested inside a $(...) passes; a newline between the
// previous $(...) and the CR part passes). Returns the offending part ({ start, end }) or null. bash -n does not see it. Checked on 417 real commands
// containing $'\: all 22 that failed were found, none of the 395 that passed was flagged.
export function findCrParserBug(command, tokenized = tokenizeBash(command)) {
  const text = String(command ?? '');
  let found = null;
  // The measurement above covers the substitutions of double quotes and their parameters. The words of an array assignment or
  // extglob group, and the expansions of an arithmetic expression, are not read here: neither form has been measured on Git Bash.
  const hasCr = (unit) => {
    let cr = false;
    const visit = (q, ancestors) => {
      if (ancestors.some((a) => a.kind === 'group' || a.kind === 'arith')) return;
      if (q.kind === 'ansi' && ansiProducesCarriageReturn(q.text)) cr = true;
    };
    if (unit.kind === 'cmdsub') walkBashParts(unit.tokens, visit);
    else walkParts(unit.parts || [], visit);
    return cr;
  };
  const visitDouble = (dq) => {
    const units = [];
    const collect = (parts) => {
      for (const p of parts) {
        if (p.kind === 'cmdsub') units.push(p);
        else if (p.kind === 'param' && p.parts) { units.push(p); collect(p.parts); }
      }
    };
    collect(dq.parts);
    for (const unit of units) {
      if (found) return;
      if (!hasCr(unit)) continue;
      let previous = null;
      for (const v of units) if (v.kind === 'cmdsub' && v.end <= unit.start && (!previous || v.end > previous.end)) previous = v;
      if (!previous || text.slice(previous.end, unit.start).includes('\n')) continue;
      found = { start: unit.start, end: unit.end };
    }
  };
  // Only double-quoted strings that are not inside a command substitution, backtick or process substitution.
  const scan = (list) => {
    for (const p of list) {
      if (found) return;
      if (p.kind === 'double') visitDouble(p);
      else if (p.kind === 'param' && p.parts) scan(p.parts);
    }
  };
  for (const t of tokenized.tokens) {
    if (found) break;
    if (t.type === 'word') scan(t.parts);
    else if (t.type === 'redir' && t.target) scan(t.target.parts);
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------------------
// Checks.
// ---------------------------------------------------------------------------------------------------------------------------

const groupDigits = (x) => String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
const oneLine = (text, max = 80) => {
  const t = String(text).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
};

let bashPathCache;
// Bash for the syntax check. Windows: Git for Windows usr\bin\bash.exe (the bin\bash.exe launcher is about twice as slow),
// never the bash.exe of WSL from PATH. Linux: /bin/bash or /usr/bin/bash. macOS: only a Homebrew bash (/bin/bash 3.2 rejects bash 4
// syntax such as ;& or |&). null when none is found (check skipped).
export function findBashForSyntax(platform = process.platform, env = process.env) {
  if (bashPathCache !== undefined && platform === process.platform && env === process.env) return bashPathCache;
  const candidates = [];
  if (platform === 'win32') {
    if (env.CLAUDE_CODE_GIT_BASH_PATH) candidates.push(join(dirname(dirname(env.CLAUDE_CODE_GIT_BASH_PATH)), 'usr', 'bin', 'bash.exe'), env.CLAUDE_CODE_GIT_BASH_PATH);
    for (const root of [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files', env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs')]) {
      if (root) candidates.push(join(root, 'Git', 'usr', 'bin', 'bash.exe'), join(root, 'Git', 'bin', 'bash.exe'));
    }
  } else if (platform === 'darwin') {
    candidates.push('/opt/homebrew/bin/bash', '/usr/local/bin/bash');
  } else {
    candidates.push('/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash');
  }
  const found = candidates.find((p) => { try { return existsSync(p); } catch { return false; } }) ?? null;
  if (platform === process.platform && env === process.env) bashPathCache = found;
  return found;
}

// bash -n with the command on stdin (stdin is not cut). Returns { ran, code, stderr, timedOut, ms, syntaxError, heredocWarning }.
// syntaxError only for exit 2 with a parser message: a crashed bash (MSYS2 fatal error, 0xC0000142 under load) is not a verdict.
export function bashSyntaxCheck(text, { platform = process.platform, env = process.env, timeoutMs = SYNTAX_TIMEOUT_MS, bashPath } = {}) {
  const bash = bashPath ?? findBashForSyntax(platform, env);
  if (!bash) return { ran: false, reason: platform === 'darwin' ? 'old-bash' : 'no-bash' };
  const started = process.hrtime.bigint();
  const childEnv = { ...env, LC_ALL: 'C', LANG: 'C' };
  delete childEnv.BASH_ENV;
  delete childEnv.ENV;
  // extglob is on so that a script that turns it on itself (shopt -s extglob on an earlier line) is not rejected; the Bash tool
  // turns it off before eval, so extglob syntax on the first line is a false negative here, never a false denial.
  const r = spawnSync(bash, ['--norc', '--noprofile', '-O', 'extglob', '-n'], { input: text, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: childEnv, maxBuffer: 1024 * 1024 });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  if (r.error && r.error.code === 'ETIMEDOUT') return { ran: true, timedOut: true, ms };
  // EPIPE with an exit status: bash exited before reading all of the input. It still ran, so its
  // status decides below (a crashed bash is a bash-failure, not a missing check).
  if (r.error && !(r.error.code === 'EPIPE' && r.status !== null)) return { ran: false, reason: String(r.error.code || r.error.message), ms };
  if (r.status === null) return { ran: true, timedOut: true, ms };
  const stderr = String(r.stderr || '');
  const heredoc = /warning: here-document at line \d+ delimited by end-of-file \(wanted `([^']*)'\)/.exec(stderr);
  const syntaxError = r.status === 2 && /syntax error|unexpected EOF|unexpected end of file/.test(stderr);
  return { ran: true, code: r.status, stderr, ms, syntaxError, ...(r.status !== 0 && !syntaxError ? { reason: 'bash-failure' } : {}), heredocWarning: heredoc ? heredoc[0] : null, heredocWanted: heredoc ? heredoc[1] : null };
}

const cleanBashMessage = (stderr) => stderr.split('\n').map((l) => l.trim()).filter(Boolean)
  .map((l) => l.replace(/^(?:\/[^:]*\/)?bash(?:\.exe)?: /, '')).slice(0, 3).join(' | ');

function syntaxHint(command, message) {
  const hints = [];
  if (/matching `\`'/.test(message)) hints.push('a backtick inside "..." (for example in git commit -m) opens a command substitution: pass the message with git commit -F <file> or in single quotes, or escape the backtick with a backslash');
  if (/matching `"'/.test(message) && /[A-Za-z]:\\[^"\n]*\\"/.test(command)) hints.push('a Windows path ends with a backslash right before the closing " (\\" is a literal quote, not the end of the string): drop the trailing backslash or write the path with forward slashes');
  if (/matching `''/.test(message) && /\b(ssh|powershell(?:\.exe)?|pwsh|bash -c|sh -c)\b/.test(command)) hints.push("an apostrophe inside '...' ends the string: for ssh or powershell, upload the script as a file or pipe it on stdin (ssh host 'bash -s' < file) instead of nesting quotes");
  if (/matching `"'/.test(message) && /\bpython[0-9.]*(?:\.exe)?"?\s+(?:-X\s+\S+\s+)?-c\s+"/.test(command)) hints.push('python -c "..." with a " in the code: write the code to a file and run it, or pipe it on stdin');
  return hints.join('; ');
}

function commandExcerpt(command, start, end) {
  const from = Math.max(0, start - 10);
  return oneLine(String(command).slice(from, Math.min(String(command).length, end + 10)), 120);
}

// A here-document delimiter the tokenizer alone may trust: quoted, or a plain name (EOF, PY). Without bash -n an unquoted digit
// after << is far more often a shift (( n = 1 << 3 )) than a here-document.
const delimiterLooksReal = (h) => h.quoted || /^[A-Za-z_][A-Za-z0-9_]*$/.test(h.delimiter);

// All checks for one Bash command. Returns { decision: 'allow' | 'deny', reason, context, checks, length, syntax }.
// timeoutMs: limit of bash -n; the hook passes syntaxTimeoutMs(env) (OMC_SHELL_SYNTAX_TIMEOUT_MS, default 1 s).
// devNullProbe: replaces the lstat probe of /dev/null that the repair recipe of the /dev guard consults.
export function checkBashCommand(command, { platform = process.platform, env = process.env, syntax = true, bashPath, timeoutMs = SYNTAX_TIMEOUT_MS, devNullProbe, cwd } = {}) {
  const text = String(command ?? '');
  const win = platform === 'win32';
  const checks = [];
  const denials = [];
  const warnings = [];
  const length = effectiveBashLength(text);
  let syntaxResult = { ran: false, reason: 'not-needed' };

  const denyAt = lengthDenyAt(env);
  if (win && length.effective >= denyAt) {
    checks.push('length');
    denials.push(`The command has ${groupDigits(length.chars)} characters (${groupDigits(length.effective)} effective: the Bash tool turns each of the ${groupDigits(length.apostrophes)} apostrophes into '"'"' and adds about ${LENGTH_WRAPPER} characters of wrapper), and Git Bash on Windows cuts the command after about ${groupDigits(LENGTH_CUT_AT)} characters, so its tail would be lost (usually "unexpected EOF" or a silently shortened here-document, sometimes only part of the command runs). Write the script to a file (for example with the Write tool) and run it with one short command such as bash script.sh, or pass the script to bash on stdin. Without a file tool, split the command into several calls below 7 000 effective characters, for example appending the file in parts with cat >> file <<'EOF'. Denial threshold: ${groupDigits(denyAt)} effective characters.`);
  }

  const halved = win ? gitBashHalved(text) : text;
  const runs = win ? halvedBackslashRuns(text) : [];
  if (runs.length) {
    checks.push('backslash');
    const first = runs[0];
    warnings.push(`Git Bash on Windows halves runs of backslashes in the command text (\\\\ becomes \\; here ${runs.length} ${runs.length === 1 ? 'place' : 'places'}, first: "${commandExcerpt(text, first.index, first.index + first.length)}"), also inside '...' and inside a <<'EOF' here-document; only backslashes directly before " are kept. Write paths with forward slashes, and put code that needs backslashes (Python, regular expressions, printf) in a file. Check the output for a changed meaning.`);
  }

  if (!denials.length) {
    const tokenized = tokenizeBash(halved);
    const dev = checkBashDevPath(text, tokenized, { platform, devNullProbe, cwd });
    checks.push(...dev.checks);
    if (dev.denial) denials.push(dev.denial);
    if (win && !denials.length) { // one denial at a time, as without the /dev guard
      const bug = findCrParserBug(halved, tokenized);
      if (bug) {
        checks.push('cr-parser');
        denials.push(`Parser bug of bash 5.3 in Git Bash: in one "..." string, a $(...) or \${...} holding $'\\r' (a carriage return) after another $(...) fails with "unexpected EOF while looking for matching )" (at: "${commandExcerpt(halved, bug.start, Math.min(bug.end, bug.start + 60))}"); bash -n does not see it. Alternatives: grep -c -P '\\r$' file, tr -cd '\\r' < file | wc -c, or CR=$'\\r' in a separate statement and "$CR" inside the substitutions (or put each substitution in its own "...").`);
      }
    }
    const minChars = SYNTAX_MIN_CHARS[platform] ?? SYNTAX_MIN_CHARS.default;
    const needsSyntax = syntax && !denials.length && /["'`]|<</.test(halved) && halved.length > minChars;
    if (needsSyntax) syntaxResult = bashSyntaxCheck(halved, { platform, env, bashPath, timeoutMs });
    // Trusted: bash answered in time, either with 0 or with a real parser error (a crashed bash says nothing about the command).
    const trusted = syntaxResult.ran && !syntaxResult.timedOut && (syntaxResult.code === 0 || syntaxResult.syntaxError);
    const unterminated = tokenized.heredocs.find((h) => !h.terminated && (trusted || delimiterLooksReal(h)));
    if (trusted && syntaxResult.syntaxError) {
      checks.push('syntax');
      const message = cleanBashMessage(syntaxResult.stderr) || `exit code ${syntaxResult.code}`;
      const hint = syntaxHint(halved, message);
      const halvingNote = runs.length ? ' Note: the text checked is the command after Git Bash halves backslashes, because that is the text bash will see.' : '';
      denials.push(`bash -n rejects the command: ${message}.${hint ? ` Likely cause: ${hint}.` : ''} Check that every ', " and \` is closed; write longer or nested code to a file and run it with a short command.${halvingNote}`);
    } else if (!denials.length && unterminated && (!trusted || syntaxResult.heredocWarning)) {
      // bash -n exits 0 on a here-document without its closing line and only warns. The warning alone is not enough ("EOF)"
      // inside $(...) warns but works), so the tokenizer must agree; without a trusted bash -n (short command on Windows, no
      // bash, timeout, crash) the tokenizer decides alone, and only for a delimiter that looks like one.
      checks.push('heredoc');
      denials.push(heredocMessage(unterminated.delimiter));
    }
  }

  const decision = denials.length ? 'deny' : 'allow';
  const context = warnings.map((w) => `[SHELL CHECK] ${w}`).join('\n');
  const reason = denials.length ? [...denials, ...warnings].map((d) => `[SHELL CHECK] ${d}`).join('\n') : '';
  return { decision, reason, context: decision === 'deny' ? '' : context, checks, length, syntax: syntaxResult };
}

function heredocMessage(delimiter) {
  return `The here-document <<${delimiter} has no closing line "${delimiter}" (bash: here-document delimited by end-of-file), so the rest of the command would become its body. The closing line must hold only the delimiter, from the start of the line (with <<- only tabs may precede it) and without trailing spaces; write a long here-document to a file instead.`;
}

const SSH_NAME = /(?:^|[\\/])ssh(?:\.exe)?$/i;

// Checks for one PowerShell command (warnings only).
export function checkPowerShellCommand(command, { platform = process.platform } = {}) {
  const text = String(command ?? '');
  const segs = tokenizePowerShell(text);
  const code = segs.filter((s) => s.kind === 'code').map((s) => s.text).join(' ');
  const checks = [];
  const warnings = [];
  // ssh by name in code, or a quoted path to ssh(.exe) called with & ("& 'C:\...\ssh.exe' host ...").
  const sshInCode = /(?:^|[\s;|&({])(?:[^\s'"]*[\\/])?ssh(?:\.exe)?(?=\s|$)/i.test(code);
  const sshCalled = segs.some((s, k) => (s.kind === 'single' || s.kind === 'double') && SSH_NAME.test(s.text.slice(1, -1)) && k > 0 && segs[k - 1].kind === 'code' && /&\s*$/.test(segs[k - 1].text));
  if ((sshInCode || sshCalled) && segs.some((s) => (s.kind === 'double' || s.kind === 'here-double') && s.text.includes('\\$'))) {
    checks.push('ps-ssh-dollar');
    warnings.push("In PowerShell \\$ is not an escape: inside \"...\" PowerShell still expands $(...) and $variable locally before ssh sends the command. Write the remote command in single quotes '...' (double an apostrophe inside: '') or in a here-string @'...'@, and build any value from PowerShell beforehand ($cmd = 'echo ' + $x).");
  }
  if (platform === 'win32' && /(?:\d|\*)?>{1,2}\s*\/dev\/null(?![\w/])/.test(code)) {
    checks.push('ps-dev-null');
    warnings.push('In PowerShell on Windows 2>/dev/null writes to the file C:\\dev\\null and fails with an Out-File error ("Could not find a part of the path"); write 2>$null or pipe to Out-Null.');
  }
  return { decision: 'allow', reason: '', context: warnings.map((w) => `[SHELL CHECK] ${w}`).join('\n'), checks };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Logs: checks.jsonl (one row per checked command) and errors.jsonl (error classes of tool results), in
// OMC_SHELL_CHECKS_LOG_DIR, else the logDir the hook passes (<state root>/state/shell-checks), else ~/.omc/state/shell-checks.
// A file above 50 MB is renamed to <name>-<YYYYMMDD-HHmmss>.jsonl (UTC) before the next append; the newest two renamed
// files are kept, older ones are deleted. The command text goes to the
// log only with a denial: at most 300 characters, after masking secrets.
// ---------------------------------------------------------------------------------------------------------------------------

export const LOG_MAX_BYTES = 50 * 1024 * 1024;
const ROTATED_KEPT = 2;

export function shellLogDir(env = process.env, logDir) {
  return env.OMC_SHELL_CHECKS_LOG_DIR || logDir || join(homedir(), '.omc', 'state', 'shell-checks');
}

function rotateLog(path, now = new Date()) {
  try {
    if (statSync(path).size <= LOG_MAX_BYTES) return;
    const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
    const target = path.replace(/\.jsonl$/, '') + '-' + stamp + '.jsonl';
    if (!existsSync(target)) renameSync(path, target);
    const base = path.replace(/\.jsonl$/, '');
    const dir = dirname(path);
    const prefix = base.slice(dir.length + 1) + '-';
    const rotated = readdirSync(dir).filter((f) => f.startsWith(prefix) && /^-\d{8}-\d{6}\.jsonl$/.test(f.slice(prefix.length - 1))).sort();
    for (const old of rotated.slice(0, -ROTATED_KEPT)) unlinkSync(join(dir, old));
  } catch { /* missing file or a lost rename race: the append goes on */ }
}

export function appendShellLog(name, row, { env = process.env, logDir } = {}) {
  try {
    const dir = shellLogDir(env, logDir);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    rotateLog(path);
    appendFileSync(path, JSON.stringify(row) + '\n', 'utf8');
  } catch { /* logging never breaks the hook */ }
}

// Identifiers that tie a row to a session, a tool call, a subagent (agent_id and agent_type are set only for a call made
// inside one) and a prompt. The field and input names mirror jevLogContextOf in jev-resolve.mjs, which this module does
// not import so that it stays self-contained.
function logContextOf(data) {
  const context = {};
  for (const [key, names] of [['session_id', ['session_id', 'sessionId']], ['tool_use_id', ['tool_use_id', 'toolUseId']], ['cwd', ['cwd', 'directory']], ['agent_id', ['agent_id', 'agentId']], ['agent_type', ['agent_type', 'agentType']], ['prompt_id', ['prompt_id', 'promptId']]]) {
    const value = names.map((name) => data?.[name]).find((candidate) => typeof candidate === 'string' && candidate !== '');
    if (value !== undefined) context[key] = value.slice(0, 1000);
  }
  return context;
}

// The rules of scripts/lib/jev-mask.mjs (copied, so that this module stays self-contained), in time linear in the text
// length; the comments there say why the mysql, JWT and KEY= rules have their shape.
export function maskSecrets(text) {
  // The private key blocks run first (a pair value holding a key block is masked as a block), then the split rule reads what they
  // leave. Every other rule then reads that same text and only reports what it would mask, so none can erase the field name, the
  // separator, the quote or the marker that another one needs, whatever their order (src/__tests__/jev-mask.test.mjs pins it with
  // keys that start with each kind of token). What each rule masks is joined with the rest, and a part masked twice is masked once.
  // Then the long-string rule reads the result, and the whole is read once more, which only adds masking.
  return maskRules(maskSplitValues(String(text ?? '').replace(/(-{4,5} ?BEGIN [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5})[\s\S]*?(-{4,5} ?END [A-Z0-9 ]*(?:-(?!-)[A-Z0-9 ]*)*PRIVATE KEY(?: BLOCK)? ?-{4,5}|$)/g, '$1***$2')), [
    // [pattern, what of a match stays (a length, or a function of the match; by default its first group), what replaces the rest].
    // URL credentials (a function rule: urlPasswordParts reads the password in one scan), headers, flags and the word rules that need a marker:
    [urlPasswordParts],
    [/((?:authorization|proxy-authorization)(?:["'][ \t]*:[ \t]*["']?|\s*:\s*(?:["']\s*(?=(?:bearer|basic|token)\s+))?)(?:(?:bearer|basic|token)\s*)?)[^\s"']+/gi],
    // Any other scheme (Bot, Digest, ...) goes with its credential: the scheme word is not kept. A credential that starts with `name=`
    // (Digest: `username="u", response="..."`) is masked to the end of the line, quotes included; any other is one raw value after the scheme.
    [/((?:authorization|proxy-authorization)(?:["'][ \t]*:[ \t]*["']?|\s*:\s*(?:["']\s*(?=[A-Za-z][A-Za-z0-9._-]*[ \t]+))?))(?!(?:bearer|basic|token)[ \t])(?:[A-Za-z][A-Za-z0-9._-]*[ \t]+[A-Za-z][A-Za-z0-9_-]*=[^\r\n]*|[A-Za-z][A-Za-z0-9._-]*[ \t]+[^\s"']+)/gi],
    [/((?:set-)?cookie(?:["'][ \t]*:[ \t]*["']?|\s*:\s*))[^\r\n"']+/gi],
    [/\b(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi],
    [/((?:^|\s)(?:-u|--user)(?:\s+|=)["']?[^\s:"']+:)[^\s"']+/g],
    [/((?:^|\s)--(?:password|passwd|pass|token|secret|api-key|apikey|access-token|auth-token|client-secret)(?:\s+|=)["']?)[^\s"']+/gi],
    // At each step ` -p` and a value is tried before the segment end (\n | ; &); a word without a value keeps its segment
    // unchanged, as a later mysql word of the same segment cannot find a value the earlier one missed.
    [/(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n|;&]*?)(?:(\s-p)[^\s"']+|(?=[\n|;&]|$))/g, (m) => m[1].length + (m[2]?.length ?? Infinity)],
    [/(\bsshpass\s+-p\s*["']?)[^\s"']+/g],
    // Token prefixes:
    // A prefix behind an underscore (`env_<key>`) is read too: a word boundary sees no start there, so the prefixes read what no letter or digit precedes.
    [/(?<![A-Za-z0-9])(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{12,}/g],
    [/(?<![A-Za-z0-9])(gh[pousr]_|github_pat_|glpat-|xox[abprs]-)[A-Za-z0-9_-]{10,}/g],
    // `gsk_` also starts the functions of GTK's GSK library and `xai-` ordinary package names: a key has 20 letters and digits.
    [/(?<![A-Za-z0-9])(gsk_|xai-)[A-Za-z0-9]{20}[A-Za-z0-9_-]*/g],
    // A Google API key is `AIza` and 35 characters; a key of letters only is not a long mixed string.
    [/(?<![A-Za-z0-9])(AIza)[0-9A-Za-z_-]{35}/g],
    [/(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, 4], // AWS key ids: AKIA, temporary ASIA, and the ABIA and ACCA kinds
    // A JWT, or else the rest of the run kept unchanged; the run class has no dot, so a match with a dot is the JWT.
    [/\beyJ(?:[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]*)/g, (m) => m[0].includes('.') ? 3 : Infinity],
    // A whole word containing a keyword: the lookahead finds the keyword once, then the word is read to its end.
    [KEYWORD_ASSIGNMENT, undefined, (m) => m[2] || m[3] ? '*** ***' : '***'],
    [NAMED_VALUE],
  ], [
    // The long mixed letter-digit strings, read on what the rules above made: `sk-***` is not one.
    [/(?<![A-Za-z0-9+_-])(?=[A-Za-z0-9+_-]*\d)(?=[A-Za-z0-9+_-]*[A-Za-z])[A-Za-z0-9+_-]{32,}={0,2}/g, 0],
  ]);
}

// Field names in other languages. This list is the one source of every rule that reads a name: the word that is a key of its own
// (NEXT_KEY), the `name: value` rule and the classifier of a pair name are all built from it, so a name added here is known to each of
// them. A letter with a diacritic is read as itself (the precomposed letter), as its base letter alone (`haslo`, `contrasena`) and as its
// base letter followed by combining marks (`n` and U+0303, the decomposed form of `ñ`); a rule that reads JSON `\uXXXX` escapes reads
// them in a name too.
const LOCAL_NAMES = ['hasło', 'klucz', 'sekret', 'passwort', 'kennwort', 'contraseña'];
const BASE_LETTERS = { 'ł': 'l', 'ñ': 'n' };
const ENGLISH_KEYWORDS = String.raw`KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?`;
const localNames = (escapes) => {
  const marks = escapes ? String.raw`(?:[\u0300-\u036f]|\\+u03[0-6][0-9a-fA-F])*` : String.raw`[\u0300-\u036f]*`;
  const code = (letter) => letter.codePointAt(0).toString(16).padStart(4, '0');
  const letter = (ch) => {
    const base = BASE_LETTERS[ch];
    if (!base) return ch;
    const escaped = escapes ? String.raw`|\\+u(?:${code(ch)}|${code(ch.toUpperCase())})` : '';
    return `(?:${ch}${escaped}|${base}${marks})`;
  };
  return LOCAL_NAMES.map((name) => [...name.normalize('NFC')].map(letter).join('')).join('|');
};

// The `*KEY=` rule. A word that holds a secret keyword, a separator and a value; the word after a value that ends in `=` or `:` is
// taken too (`secret: x-api-key: YWJjZA=`) unless it is a key of its own: a word that holds a keyword and either ends in a separator
// (and backslashes) or has a separator after it (spaces, quotes). Whether the next word is a key is decided in one pass over that
// word: the first keyword is found by a scan that stops there (a keyword is a whole `\uXXXX` escape or a name, so a run of backslashes
// is not rescanned from each of its characters), then the word is read to its end once, and that end is tested. The test does not
// depend on where the keyword is, so a word that holds many keywords is not read again from each of them.
const WORD = String.raw`[^\s"'&;|)]`;
// After an opening quote the word is read to the closing quote or a space: a separator, a parenthesis, a comma or a brace inside the
// quotes is content, so a value that holds them is masked whole, also where the text ends before the quote. The lookbehind reads only
// the quote (never a run of spaces before the position), which keeps the rules linear.
const AFTER_QUOTE = String.raw`(?<=["'])`;
const QUOTED_WORD = String.raw`[^\s"']+`;
const VALUE_WORD = String.raw`(?:${AFTER_QUOTE}${QUOTED_WORD}|${WORD}+)`;
const KEYWORD = String.raw`${ENGLISH_KEYWORDS}|${localNames(false)}|\\u[0-9a-fA-F]{4}`;
const NEXT_KEY = String.raw`(?:(?!${KEYWORD})${WORD})*(?:${KEYWORD})${WORD}*(?!${WORD})(?:(?<=[:=]\\*)|(?:\\*["']|\s)+[:=])`;
const KEYWORD_ASSIGNMENT = new RegExp(String.raw`(\b(?=[A-Za-z0-9_]*(?:${ENGLISH_KEYWORDS}))[A-Za-z0-9_]+\b["'\]]*\s*[=:]\s*(?:\\*["'])?)(?:${AFTER_QUOTE}(?:(bearer|basic)[ \t]+)?${QUOTED_WORD}|(?:(bearer|basic)[ \t]+)?${WORD}+)(?:(?:(?<=[:=])|[ \t]+[:=])[ \t]*(?:\\*["'])?(?!${NEXT_KEY})${VALUE_WORD})?`, 'gi');

// Whitespace between the parts of a field (the name, its separator, the value): a space or a line break, also as JSON writes it into
// a string (`\n`, `\t`, `\r`, `\f` or `\uXXXX` of a whitespace character), with any number of backslashes (the run doubles each time the
// text goes through a string).
const WS_CODES = String.raw`000[9a-dA-D]|0020|00[aA]0|1680|200[0-9aA]|202[89fF]|205[fF]|3000|[fF][eE][fF][fF]`;
const WS = String.raw`(?:\s|\\+(?:[ntrf]|u(?:${WS_CODES})))`;

// The `name: value` / `name=value` rule: it masks the first word of a value (the other rules read the same text, so the marker of a
// contextual rule in that word is still read by it), and it adds the names of other languages and whitespace written as JSON writes
// it into a string.
// A value is read to the first whitespace, quote or separator. When that first word is itself a field key (`"password": "x"` inside the
// value of `hasło:`, or `x-api-key: x`), the word after its separator is the secret and is masked too, as the `KEY=` rule does, unless
// that word is a key of its own (it ends in a separator or has one after it), which is left to the rule that reads it.
const VALUE = String.raw`(?:[^\s"'&;|,}\\]|\\+(?![\\"']))+`;
// After an opening quote the word is read as in the `KEY=` rule: the closing quote or a space ends it, and a comma, a closing brace or a
// shell separator inside the quotes is content.
const QUOTED_VALUE = String.raw`(?:[^\s"'\\]|\\+(?![\\"']))+`;
const FIELD_VALUE = String.raw`(?:${AFTER_QUOTE}${QUOTED_VALUE}|${VALUE})`;
const NEXT_FIELD = String.raw`(?:(?:\\*["'])?${WS}*[:=]|(?<=[^=][:=]))${WS}*(?:\\*["'])?(?!(?=(?<word>${VALUE}))\k<word>(?:(?<=[:=])|(?:\\*["']|${WS})*[:=]))${VALUE}`;
const NAMED_VALUE = new RegExp(String.raw`((?:api[_-]?key|access[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|token|secret|${localNames(true)})(?:\\*["'])?${WS}*[:=]${WS}*(?:\\*["'])?(?:(?:bearer|basic)[ \t]+)?)${FIELD_VALUE}(?:${NEXT_FIELD})?`, 'gi');

// A value on the line after its name: a name line that holds a secret keyword and its separator, with no value after the separator on the
// line (a closing quote alone is no value: `TOKEN:`, `X-Api-Key=`, `echo "API_TOKEN:"`), takes as its value the first run of the next line that holds a letter or a digit
// (after blank lines), the last such run of that line (`echo <value>`), and any run of at least four characters with a letter and a digit.
// A line that is no value is skipped: a markdown heading, a `---` delimiter, or a `Name: value` field of its own (a header or a key).
// A PEM private key header is no value either, but the rest of its line is one: the header is kept (after an optional quote or escaped
// quote, as the key rule leaves it, `-----BEGIN PRIVATE KEY-----***-----END PRIVATE KEY-----`, or with its first word masked by a value
// rule, `"*** PRIVATE KEY-----`), and the words after it on that line are masked, so a secret placed after a key's END is read.
// A serialized line break (`\n` in a JSON text) is a line break too. Where a value starts on the name line, the KEY= and name:
// value rules read it (their whitespace crosses the line break), so this rule reads only the rest. Linear: every line is read once.
const SPLIT_BREAK = /(\r\n?|[\n\u0085\u2028\u2029]|(?<!\\)\\+(?:(?:r\\+)?[nr]|u(?:00(?:0[a-dA-D]|85)|202[89])))/;
const SPLIT_KEYWORD = String.raw`(?=[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?))[A-Za-z0-9_]+`;
const SPLIT_NAME = new RegExp(String.raw`(?:^|[^\p{L}\p{N}_])(?=${SPLIT_KEYWORD}\b["'\]]*[^\S\n]*[:=])${SPLIT_KEYWORD}\b["'\]]*[^\S\n]*[:=](?![^\S\n]*(?:(?!\\+$)[^\s"'&;|)]|\\*["'][^\S\n]*\S))`, 'iu');
const SPLIT_NOT_VALUE = /^[^\S\n]*(?:#{1,6}(?:\s|$)|-{3,}|[A-Za-z][A-Za-z0-9_.-]*:(?:\s|$))/;
// The PEM private key header of a value line: an indent, an optional quote or escaped quote, then `-----BEGIN ` (or the `*** ` of a value
// rule that masked its first word), the type, `PRIVATE KEY`, and the END part the key rule leaves on the same line. The prefix is
// mandatory, so a run of spaces before it is read once, not once per start.
const SPLIT_KEY_HEAD = /^[^\S\n]*(?:\\*["'`])?(?:-{4,5} ?BEGIN |\*\*\* )[A-Z0-9 -]*PRIVATE KEY(?: BLOCK)? ?-{4,5}(?:\*\*\*(?:-{4,5} ?END [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)? ?-{4,5})?)?/;
const SPLIT_VALUE_RUN = /[^\s"'&;|()]+/g;
const SPLIT_VALUE_WORD = /[\p{L}\p{N}]/u;
function splitValueLineMasked(line) {
  const runs = [...line.matchAll(SPLIT_VALUE_RUN)];
  const words = runs.filter((run) => SPLIT_VALUE_WORD.test(run[0]));
  if (!words.length) return line;
  const kept = new Set([words[0], words[words.length - 1]]);
  let out = '';
  let at = 0;
  for (const run of runs) {
    if (!kept.has(run) && !(run[0].length >= 4 && /[0-9]/.test(run[0]) && /[A-Za-z]/.test(run[0]))) continue;
    out += `${line.slice(at, run.index)}***`;
    at = run.index + run[0].length;
  }
  return out + line.slice(at);
}
// `name` is the test of a name line: SPLIT_NAME (any keyword) unless the caller passes its own (the task list passes a whole segment).
function maskSplitValues(text, name = SPLIT_NAME) {
  if (!/[=:]/.test(String(text ?? ''))) return text;
  const lines = String(text).split(SPLIT_BREAK); // a line, its break, the next line, ...
  let changed = false;
  for (let i = 0; i + 2 < lines.length; i += 2) {
    if (!name.test(lines[i])) continue;
    let at = i + 2;
    while (at < lines.length && /^[ \t]*$/.test(lines[at])) at += 2; // blank lines between the name and the value
    if (at >= lines.length) continue;
    const keyHead = SPLIT_KEY_HEAD.exec(lines[at])?.[0] ?? '';
    if (!keyHead && SPLIT_NOT_VALUE.test(lines[at])) continue;
    const masked = keyHead + splitValueLineMasked(lines[at].slice(keyHead.length));
    if (masked !== lines[at]) { lines[at] = masked; changed = true; }
  }
  return changed ? lines.join('') : text;
}

// A field key that holds JSON `\uXXXX` escapes in any of its letters (`h\u0061s\u0142o`, `p\u0061ssword`), which the name list above does not
// read: the key is decoded and classified as the key of a pair is, and the value is masked when it names a secret. The key is a run of
// word characters and escapes (not of whitespace, which stays the separator; a key that holds spaces or punctuation is quoted, and a quoted
// key is read whole by the pair scanner, below), read from its start only, so each character is read once. A key that is not read whole is not read past its
// separator either, so what follows it is read as the text it is: `m\u0079:p\u0061ssword=x` holds the key `m\u0079` and then the key
// `p\u0061ssword`. A key starts after a whitespace escape (`\n`, `\t`, `\r`, `\f` or `\u0020`) as after a space.
const KEY_ESCAPE = String.raw`\\+u(?!(?:${WS_CODES}))[0-9a-fA-F]{4}`;
const KEY_CHAR = String.raw`[^\s\x00-\x2c\x2e\x2f\x3a-\x40\x5b-\x5e\x60\x7b-\x7f]`;
const KEY_CHAR_AT = new RegExp(KEY_CHAR);
const KEY_ESCAPE_AT = new RegExp(KEY_ESCAPE, 'y');
const KEY_SEPARATOR_AT = new RegExp(String.raw`(?:\\*["'])?${WS}*[:=]${WS}*(?:\\*["'])?`, 'y');
const WS_ESCAPE_END = new RegExp(String.raw`\\+(?:[ntrf]|u(?:${WS_CODES}))$`);
const WS_ESCAPE_AT = new RegExp(String.raw`\\+(?:[ntrf]|u(?:${WS_CODES}))`, 'y');
// A key starts where no key character and no backslash comes before it, or where a whitespace escape ends: the lookbehind of the key
// reading, checked on the characters before the start.
function keyStartsAt(source, at) {
  if (at === 0) return true;
  const before = source[at - 1];
  if (before === '\\') return false;
  if (!KEY_CHAR_AT.test(before)) return true;
  return WS_ESCAPE_END.test(source.slice(Math.max(0, at - 8), at));
}
// The run of key characters and escapes that starts at `at`: where it ends, and whether an escape is in it.
function keyRunAt(source, at) {
  let end = at;
  let escaped = false;
  while (end < source.length) {
    if (KEY_CHAR_AT.test(source[end])) {
      end++;
    } else if (source[end] === '\\') {
      KEY_ESCAPE_AT.lastIndex = end;
      if (!KEY_ESCAPE_AT.test(source)) break;
      end = KEY_ESCAPE_AT.lastIndex;
      escaped = true;
    } else {
      break;
    }
  }
  return { end, escaped };
}
// The keys that hold a JSON escape, each with the separator after it: { index, key, length }. The text is read once, from start to end,
// without a regular expression that repeats over a run: a run of many characters overflowed the regex stack. A whitespace escape ends
// the run before it (a key after `\n` or `\u0020` starts after it), so the scan skips it and starts a run there.
function escapedKeys(source) {
  const keys = [];
  let at = 0;
  while (at < source.length) {
    const ch = source[at];
    if (ch === '\\') {
      KEY_ESCAPE_AT.lastIndex = at;
      if (!KEY_ESCAPE_AT.test(source)) {
        // Not an escape of a key: a whitespace escape is skipped, and any other run of backslashes starts no key.
        WS_ESCAPE_AT.lastIndex = at;
        if (WS_ESCAPE_AT.test(source)) at = WS_ESCAPE_AT.lastIndex;
        else while (source[at] === '\\') at++;
        continue;
      }
    } else if (!KEY_CHAR_AT.test(ch)) {
      at++;
      continue;
    }
    const { end, escaped } = keyRunAt(source, at);
    if (escaped && keyStartsAt(source, at)) {
      KEY_SEPARATOR_AT.lastIndex = end;
      const separator = KEY_SEPARATOR_AT.exec(source);
      if (separator) {
        keys.push({ index: at, key: source.slice(at, end), length: end - at + separator[0].length });
        at = end + separator[0].length;
        continue;
      }
    }
    // Positions inside the run start no key, so the scan goes on at the end of the run.
    at = end;
  }
  return keys;
}
const FIELD_VALUE_AT = new RegExp(FIELD_VALUE, 'y');
// The masked part (from, to, replacement) of the value of each field whose escaped key names a secret.
function keyParts(source) {
  const parts = [];
  // A key that starts inside a value that is masked already is masked with it, so each value is read once.
  let masked = 0;
  for (const m of escapedKeys(source)) {
    if (m.index < masked || !secretPairName(m.key)) continue;
    FIELD_VALUE_AT.lastIndex = m.index + m.length;
    const value = FIELD_VALUE_AT.exec(source);
    if (!value) continue;
    masked = FIELD_VALUE_AT.lastIndex;
    parts.push([masked - value[0].length, masked, '***']);
  }
  return parts;
}

// A quote delimiter at escaping depth 0 (a plain quote), 1 (inside a JSON string: `\"`), 2 (shell-escaped before it went into the
// JSON string: `\\\"`), 3 (7 backslashes) and so on up to 8 (255 backslashes): a maximal run of backslashes whose length is 2^depth - 1 plus a multiple of 2^(depth + 1),
// then the quote. Runs of other lengths are escaped quotes inside the string (the raw text has an odd run before its quote), so the
// string body is every character that does not start a delimiter, and a scan stops at the next delimiter, which keeps the rules linear.
const QUOTE_DEPTHS = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((depth) => String.raw`(?<!\\)(?:\\{${2 << depth}})*\\{${(1 << depth) - 1}}"`);
const stringBody = (delim) => String.raw`(?:(?!${delim})[^\n])`;

// In a pair, a closing quote counts only when a terminator follows it (a space, a comma, a bracket, a separator, another quote or the
// end); if another character follows, the close was misread, and the value is masked up to the next field instead.
const AFTER_CLOSE = String.raw`(?=[\s,}\])&;|"'\\]|$)`;

// Name/value pairs in JSON text, `{"Name":"DB_PASSWORD","Value":"hunter2zz"}` or the AWS SSM form with `"Type":"SecureString"`:
// the value is masked when the name holds a secret word. The scalar fields of one flat object (consecutive `"key": scalar` fields,
// separated by commas only) are read once, in order; a key ending in `name`, `key` or `type` is a name, one ending in `value` or `val`
// a value, and a value goes with the names of its own prefix (`oldName` and `oldValue`), or else with the names without a prefix.
// The text is read at each quote depth, so the same pair inside a JSON string (as a tool input is sent) is found too. There is no
// length cap and no cutoff in the number of fields, and each character is read a constant number of times.
// The key of a pair field is read whole, up to its closing quote, and decoded; the word it ends in is its selector, and everything in
// front of the selector is its prefix, whatever characters it holds (`old` in `oldName`, `ns:` in `ns:name`, `my ` in `my name`, `a/b#`
// in `a/b#value`): no character class decides whether a key is recognized.
const PAIR_NAME_WORDS = ['name', 'key', 'type'];
const PAIR_VALUE_WORDS = ['value', 'val'];
const NON_WORD = /[^\p{L}\p{N}\p{M}_]/u;
// A key of ASCII letters, digits and underscores only has no escape and no separator: its head is the key itself (a shortcut, same result).
const ASCII_WORD = /^[A-Za-z0-9_]*$/;
// Whether one code point is a character `NON_WORD` keeps out of a word: a letter, digit, mark or underscore is a word character.
function isNonWord(cp) {
  return cp < 128
    ? !((cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 95)
    : NON_WORD.test(String.fromCodePoint(cp));
}
// Where the code point that ends at `end` starts: two code units for a surrogate pair, one otherwise.
const codePointStartBefore = (text, end) =>
  end >= 2 && text.charCodeAt(end - 1) >= 0xdc00 && text.charCodeAt(end - 1) <= 0xdfff && text.charCodeAt(end - 2) >= 0xd800 && text.charCodeAt(end - 2) <= 0xdbff
    ? end - 2 : end - 1;
// A decoded key cut after its last word, in lower case: what follows it (separators, spaces, a line break or tab such as `password\n`)
// does not count, as in the word rules. One pass from the end of the key; the string is not split into code points, so a long key costs no array.
function cutHead(text) {
  const lower = text.toLowerCase();
  let end = lower.length;
  for (;;) {
    while (end > 0) {
      const start = codePointStartBefore(lower, end);
      if (!isNonWord(lower.codePointAt(start))) break;
      end = start;
    }
    if (end === 0) break;
    const lastStart = codePointStartBefore(lower, end);
    if (lastStart === 0) break;
    const prevStart = codePointStartBefore(lower, lastStart);
    const last = lower.codePointAt(lastStart);
    if (lower.codePointAt(prevStart) !== 92 || !(last === 98 || last === 102 || last === 110 || last === 114 || last === 116)) break;
    end = lastStart;
  }
  return lower.slice(0, end);
}
// The heads of a quoted key, in two readings. Every comparison of two keys, of a key and a prefix and of a key and a word reads these
// forms, so two spellings of the same key (`ns/name`, `ns\/name`, the slash as a `\uXXXX` escape) meet: the first reading is the one
// JSON gives (decodeKey), the second the key as text with only its `\uXXXX` escapes decoded, which is how the key was read before and
// how it reads where JSON takes a backslash and a letter for an escape (`ns\name` is `ns`, a line break and `ame` to JSON). A pair is
// masked when either reading says so, so the second can only add masking.
function keyHeads(key, depth) {
  if (ASCII_WORD.test(key)) {
    const lower = key.toLowerCase();
    return [lower, lower];
  }
  const json = cutHead(decodeKey(key, depth));
  return [json, key.includes('\\') ? cutHead(decodeUnicode(key)) : json];
}
// The prefix of a key head that ends in one of the selector words, or null.
function pairPrefix(head, words) {
  const word = words.find((w) => head.endsWith(w));
  return word === undefined ? null : head.slice(0, head.length - word.length);
}
const PAIR_SEPARATOR = new RegExp(String.raw`^${WS}*,${WS}*$`);
// The value of a pair field at quote depth d: a complete quoted string, or else a value whose quote is open or was misread.
// The text sent to a model is often clipped, so a value can end where the text does, and what closes a value (a bracket, a comma, a
// parenthesis) is content for as long as its quote is open: with no delimiter in the value, nothing ends it before the end of the line
// (or the next field), however many brackets and commas it holds. Only after a delimiter that no terminator followed (the close was
// misread) does a bracket that ends an object end the scan, so the next object of an array is its own group; such a bracket comes right
// after a delimiter (an escaped quote or an apostrophe is none), or is followed by the end, or by one more bracket at most and then the
// end or a comma and the start of the next member (a quote, a brace, a bracket): `abc"def},hunter2zz` is a value that goes on.
const pairValue = (d) => {
  const nextField = String.raw`,${WS}*${d}${stringBody(d)}*${d}${WS}*:`;
  const objectEnd = String.raw`[}\]](?:(?<=${d}[}\]])|(?=(?:${WS}*[}\]])?${WS}*(?:,${WS}*(?:["{\[\\]|$)|$)))`;
  return String.raw`${d}${stringBody(d)}*${d}${AFTER_CLOSE}|${d}(?:${stringBody(d)}*?(?=${nextField}|\n|$)|${stringBody(d)}*${d}[^\n]*?(?=${nextField}|${objectEnd}|\n|$))|[^,{}\[\]\s"\\]+`;
};
const PAIR_FORMS = QUOTE_DEPTHS.map((d) =>
  new RegExp(String.raw`${d}(${stringBody(d)}*)${d}${WS}*:${WS}*(${pairValue(d)})`, 'g'));
// JSON `\uXXXX` escapes of the name are read first (`DB_PASS\u0057ORD`), with any number of backslashes before the u.
const decodeUnicode = (text) => text.replace(/(?<!\\)\\+u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
// The one reading of a quoted key, whatever escapes spell it: the short escapes of a JSON string (`\\`, `\"`, `\/`, `\b`, `\f`, `\n`, `\r`,
// `\t`) are decoded left to right, once for the string of the key and once more for each level of serialization the text went through
// (the depth of the quote that delimits it), so `\\name` is a backslash and `name`, not a line break and `ame`. Then a `\uXXXX` after any
// run of backslashes is decoded, in either case of its hex digits (as it always was, whatever the depth; the two halves of a surrogate
// pair decode to the character). A key without a backslash is its own reading.
const JSON_ESCAPES = { 98: '\b', 102: '\f', 110: '\n', 114: '\r', 116: '\t' };
// One scan of the text: a backslash before `"`, `\`, `/`, `b`, `f`, `n`, `r` or `t` is decoded, as JSON reads it.
function unescapeJson(text) {
  let i = text.indexOf('\\');
  if (i < 0) return text;
  let out = '';
  let at = 0;
  while (i >= 0 && i + 1 < text.length) {
    const code = text.charCodeAt(i + 1);
    const replacement = JSON_ESCAPES[code] ?? (code === 34 || code === 92 || code === 47 ? text[i + 1] : undefined);
    if (replacement === undefined) {
      i = text.indexOf('\\', i + 1);
      continue;
    }
    out += text.slice(at, i) + replacement;
    at = i + 2;
    i = text.indexOf('\\', at);
  }
  return at === 0 ? text : out + text.slice(at);
}
function decodeKey(key, depth = 0) {
  let text = key;
  for (let level = 0; level <= depth && text.includes('\\'); level++) text = unescapeJson(text);
  return decodeUnicode(text);
}
const SECRET_PAIR_NAME = new RegExp(String.raw`${ENGLISH_KEYWORDS}|${localNames(false)}|^securestring$`, 'i');
const secretPairName = (name) => SECRET_PAIR_NAME.test(decodeUnicode(name));
// The last word of a key head: the part after its last run of non-word characters, read from the end without splitting the key.
function lastWord(head) {
  if (ASCII_WORD.test(head)) return head;
  let start = head.length;
  while (start > 0) {
    const from = codePointStartBefore(head, start);
    if (isNonWord(head.codePointAt(from))) break;
    start = from;
  }
  return head.slice(start);
}
// A quoted key read whole: decoded, it is classified by the word it ends in (the part the word rules read before a separator), so
// punctuation, spaces and escapes in front of that word do not change the result. A key that is one plain word is classified too: the
// word rules read it only where nothing but a quote stands between it and its separator (not in a serialized string).
const keyNamesSecret = (head) => SECRET_PAIR_NAME.test(lastWord(head));

// The text of a quoted value without its quotes and without the backslashes of an escaped closing quote.
function unquoted(value, quote) {
  let end = value.length;
  if (value.endsWith('"') && end > quote.length) {
    end--;
    while (end > quote.length && value[end - 1] === '\\') end--;
  }
  return value.slice(quote.length, end);
}

// The password of a URL with credentials (`scheme://user:password@host`), read in one scan. A regular expression that repeats a group
// over the password overflows the regex stack on a password with many slashes, so the scan reads it character by character. A `//`
// starts a URL; its user is the run up to the first `/`, whitespace, `:` or `@`, and that run must end in a `:`. The password runs to the
// last `@` before the next whitespace or `//`, and it is masked when it is not empty. The scan goes on at that `@`, or after the `//` of
// a URL that does not match.
const URL_USER_STOP = /[/\s:@]/;
const URL_SPACE = /\s/;
function urlPasswordParts(source) {
  const parts = [];
  let at = source.indexOf('//');
  while (at >= 0) {
    let j = at + 2;
    while (j < source.length && !URL_USER_STOP.test(source[j])) j++;
    let next = -1;
    if (source[j] === ':') {
      const from = j + 1;
      let end = from;
      while (end < source.length && !URL_SPACE.test(source[end]) && !(source[end] === '/' && source[end + 1] === '/')) end++;
      let last = end - 1;
      while (last >= from && source[last] !== '@') last--;
      if (last > from) {
        parts.push([from, last, '***']);
        next = last;
      }
    }
    at = source.indexOf('//', next >= 0 ? next : at + 1);
  }
  return parts;
}

// Applies the rules to one text, and then once more to what it made (a value that only shows once the first value of a field is
// masked, as in `key: a'= b`, is found by the second pass, which only adds masking). A rule is [pattern, keep, replacement]: each
// match of the pattern keeps its first `keep` characters (by default its first group) and the rest is replaced; a rule that keeps all of
// a match masks nothing there. The replacement is a string or a function of the match. The pair scanner and the scanners of quoted and
// escaped keys add their own parts. Parts that overlap or touch are joined and take the replacement of the part that starts first (the
// longer one on a tie, then the one that came first). The last rules read the result of the others: a token that a rule masked and
// kept the kind of (`sk-***`) is no longer a long string.
function maskRules(source, rules, lastRules) {
  const pass = (text) => maskParts(maskParts(text, rules, (t) => pairParts(t).concat(keyParts(t))), lastRules, () => []);
  const once = pass(source);
  return once === source ? once : pass(once);
}
function maskParts(source, rules, scan) {
  const parts = [];
  for (const [pattern, keep = (m) => m[1].length, replacement = '***'] of rules) {
    if (typeof pattern === 'function') { // a rule that is a function of the text returns its parts (urlPasswordParts)
      for (const part of pattern(source)) parts.push(part);
      continue;
    }
    for (const m of source.matchAll(pattern)) {
      const from = m.index + (typeof keep === 'function' ? keep(m) : keep);
      const to = m.index + m[0].length;
      if (from < to) parts.push([from, to, typeof replacement === 'function' ? replacement(m) : replacement]);
    }
  }
  const all = parts.concat(scan(source));
  all.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let at = 0;
  for (let i = 0; i < all.length;) {
    const [from, , replacement] = all[i];
    let to = all[i][1];
    for (i++; i < all.length && all[i][0] <= to; i++) to = Math.max(to, all[i][1]);
    out += source.slice(at, from) + replacement;
    at = to;
  }
  return out + source.slice(at);
}

// The masked part (from, to, replacement) of the value of each field of a name/value pair whose name names a secret, and of each
// field whose key names a secret: the keys are read whole, at every quote depth.
function pairParts(source) {
  const parts = [];
  if (!source.includes('"')) return parts;
  for (const [depth, field] of PAIR_FORMS.entries()) {
    if (depth && !source.includes('\\'.repeat((1 << depth) - 1) + '"')) continue;
    const cuts = new Set();
    let group = [];
    const read = (headOf) => {
      const names = new Set();
      const secret = new Set();
      for (const f of group) {
        const prefix = f.quote ? pairPrefix(headOf(f), PAIR_NAME_WORDS) : null;
        if (prefix === null) continue;
        names.add(prefix);
        if (secretPairName(unquoted(f.value, f.quote))) secret.add(prefix);
      }
      // A value goes with the names of its own prefix, or else with the names without a prefix; `paired` holds the prefixes of the names
      // that have a value.
      const paired = new Set();
      for (const f of group) {
        const prefix = pairPrefix(headOf(f), PAIR_VALUE_WORDS);
        if (prefix === null) continue;
        const name = names.has(prefix) ? prefix : '';
        paired.add(name);
        if (secret.has(name)) cuts.add(f);
      }
      // A key that ends in a secret word masks its value, whatever stands inside the key (a colon, a space, escapes) and whether it is
      // one plain word or not. A name that has a value field to go with is the name of a pair, not a secret key: the pair rule above
      // reads that value (`{"Key":"DB_PASSWORD","Val":"x"}`).
      for (const f of group) {
        if (!keyNamesSecret(headOf(f))) continue;
        const prefix = f.quote ? pairPrefix(headOf(f), PAIR_NAME_WORDS) : null;
        if (prefix === null || !paired.has(prefix)) cuts.add(f);
      }
    };
    // A group is read in the second reading of its keys too when a key has one that differs.
    const flush = () => {
      read((f) => f.head);
      if (group.some((f) => f.plain !== f.head)) read((f) => f.plain);
      group = [];
    };
    field.lastIndex = 0;
    let end = 0;
    let m;
    while ((m = field.exec(source))) {
      if (group.length && !PAIR_SEPARATOR.test(source.slice(end, m.index))) flush();
      end = m.index + m[0].length;
      const quote = /^\\*"/.exec(m[2])?.[0] ?? '';
      const [head, plain] = keyHeads(m[1], depth);
      group.push({ head, plain, value: m[2], quote, start: end - m[2].length, end });
    }
    flush();
    // The text inside the quotes is what is masked, so the quotes stay where they are when another rule masks the same value; a value
    // whose quote is not closed gets its closing quote.
    for (const f of cuts) {
      if (/^\s*\*[*\s]*$/.test(unquoted(f.value, f.quote))) continue;
      const closed = f.quote && f.value.length >= 2 * f.quote.length && f.value.endsWith(f.quote);
      parts.push([f.start + f.quote.length, closed ? f.end - f.quote.length : f.end, closed || !f.quote ? '***' : '***' + f.quote]);
    }
  }
  return parts;
}

const excerptForLog = (text) => maskSecrets(text).slice(0, EXCERPT_CHARS);

// The hook entry point: checks for a Bash, Monitor or PowerShell call (data = hook input), one checks.jsonl row. Returns the verdict.
export function runShellChecks(toolName, data, { platform = process.platform, env = process.env, logDir } = {}) {
  const started = process.hrtime.bigint();
  if (isDevFileTool(toolName)) { // the /dev guard for the file writers: a row only for a denial or a failure of the guard, so checks.jsonl keeps one row per shell command
    const fileVerdict = checkDevFileTool(toolName, data);
    if (fileVerdict.checks.length) {
      let target = '';
      try { const fileInput = data?.tool_input || data?.toolInput || {}; target = String(fileInput.file_path ?? fileInput.notebook_path ?? ''); } catch { /* the verdict already says so */ }
      appendShellLog('checks.jsonl', { ts: new Date().toISOString(), point: 'shell-check', ...logContextOf(data || {}), tool_name: toolName, platform, decision: fileVerdict.decision, checks: fileVerdict.checks, durationMs: Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10, ...(fileVerdict.decision === 'deny' ? { reason: excerptForLog(fileVerdict.reason), command: excerptForLog(target) } : {}) }, { env, logDir });
    }
    return fileVerdict;
  }
  const input = data?.tool_input || data?.toolInput || {};
  const command = typeof input.command === 'string' ? input.command : '';
  if (!command) return { decision: 'allow', reason: '', context: '', checks: [] };
  const verdict = toolName === 'PowerShell' ? checkPowerShellCommand(command, { platform }) : checkBashCommand(command, { platform, env, timeoutMs: syntaxTimeoutMs(env), cwd: data?.cwd });
  const durationMs = Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10;
  const row = {
    ts: new Date().toISOString(),
    point: 'shell-check',
    ...logContextOf(data || {}),
    tool_name: toolName,
    platform,
    decision: verdict.decision === 'deny' ? 'deny' : verdict.context ? 'warn' : 'allow',
    checks: verdict.checks,
    chars: command.length,
    durationMs,
  };
  if (verdict.length) row.effective_chars = verdict.length.effective;
  const sx = verdict.syntax;
  if (sx && (sx.ran || sx.reason !== 'not-needed')) {
    row.syntax = { ran: sx.ran, ...(sx.ms !== undefined ? { ms: Math.round(sx.ms) } : {}), ...(sx.code !== undefined ? { code: sx.code } : {}), ...(sx.timedOut ? { timedOut: true } : {}), ...(sx.reason ? { reason: sx.reason } : {}) };
  }
  if (verdict.decision === 'deny') {
    row.reason = excerptForLog(verdict.reason);
    row.command = excerptForLog(command);
  }
  appendShellLog('checks.jsonl', row, { env, logDir });
  return verdict;
}

// Error classes in a tool result (Bash, PowerShell). Patterns are anchored to the start of a line, so a grep of a log that
// merely lists these words does not count. Returns [{ class, match }].
const ERROR_CLASSES = [
  ['unexpected-eof', /^(?:[A-Za-z]:)?[^\s"'`:]*(?:bash|sh|eval)(?:\.exe)?: (?:[^\n]{0,200}?: )?line \d+: unexpected EOF while looking for matching [^\n]*/m],
  ['heredoc-eof', /^(?:[A-Za-z]:)?[^\s"'`:]*(?:bash|sh)(?:\.exe)?: (?:[^\n]{0,200}?: )?line \d+: warning: here-document at line \d+ delimited by end-of-file[^\n]*/m],
  ['enametoolong', /\b(?:spawn ENAMETOOLONG|ENAMETOOLONG: name too long)[^\n]*/m],
  ['python-invalid-escape', /^[^\n]{0,300}?:\d+: SyntaxWarning: [^\n]*invalid escape sequence[^\n]*/m],
  ['win-path-not-found', /^(?:[A-Za-z]:)?[^\s"'`:]*(?:bash|sh)(?:\.exe)?: (?:[^\n]{0,200}?: )?(?:line \d+: )?[A-Za-z]:[^\s/\\:][^\s:]*: (?:command not found|No such file or directory)[^\n]*/m],
  ['ps-missing-terminator', /^[^\n]{0,200}The string is missing the terminator[^\n]*/m],
  ['ps-dev-null', /Could not find a part of the path '[A-Za-z]:\\dev\\null'[^\n]*/m],
];

export function classifyToolErrors(texts) {
  const text = texts.filter((t) => typeof t === 'string' && t).join('\n');
  const found = [];
  for (const [name, re] of ERROR_CLASSES) {
    const m = re.exec(text);
    if (m) found.push({ class: name, match: oneLine(maskSecrets(m[0]), 200) });
  }
  return found;
}

function toolResultTexts(data) {
  const texts = [];
  const response = data?.tool_response ?? data?.toolOutput ?? data?.tool_output;
  if (typeof response === 'string') texts.push(response);
  else if (response && typeof response === 'object') {
    for (const key of ['stderr', 'stdout', 'output', 'error']) if (typeof response[key] === 'string') texts.push(response[key]);
  }
  if (typeof data?.error === 'string') texts.push(data.error);
  return texts;
}

// Whether a tool result shows a known error class (the post hooks resolve the log directory only then).
export function hasShellToolError(data) {
  const toolName = data?.tool_name || data?.toolName || '';
  return (toolName === 'Bash' || toolName === 'PowerShell') && classifyToolErrors(toolResultTexts(data)).length > 0;
}

// The PostToolUse and PostToolUseFailure entry point: one errors.jsonl row when a Bash or PowerShell result shows a known class.
export function recordShellToolErrors(hook, data, { platform = process.platform, env = process.env, logDir } = {}) {
  const toolName = data?.tool_name || data?.toolName || '';
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return null;
  const found = classifyToolErrors(toolResultTexts(data));
  if (!found.length) return null;
  const input = data?.tool_input || data?.toolInput || {};
  const command = typeof input.command === 'string' ? input.command : '';
  const row = {
    ts: new Date().toISOString(),
    point: 'shell-error',
    ...logContextOf(data || {}),
    hook,
    tool_name: toolName,
    platform,
    classes: found.map((f) => f.class),
    matches: found.map((f) => f.match),
    is_error: hook === 'post-tool-use-failure',
    chars: command.length,
  };
  if (toolName === 'Bash') {
    const length = effectiveBashLength(command);
    row.effective_chars = length.effective;
    if (found.some((f) => f.class === 'unexpected-eof' || f.class === 'heredoc-eof')) {
      const win = platform === 'win32';
      row.cause = win && length.effective >= TRUNCATION_CAUSE_AT ? 'truncation' : win && findCrParserBug(gitBashHalved(command)) ? 'parser-bug' : 'manual';
    }
  }
  appendShellLog('errors.jsonl', row, { env, logDir });
  return row;
}
