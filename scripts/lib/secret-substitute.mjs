// Secret markers in a shell command (OMC_ENABLE_TOOLS=secrets). The model writes {{omc-secret:NAME}}; the PreToolUse hook
// replaces it in the Bash command it runs, as the last step before the output. An env secret becomes a read through
// `omc secret get NAME --nonce N`: the nonce is one use and valid for ten minutes. The model cannot write that read, or the
// `omc secret proxy` wrapper of a protected marker, itself: a shell command that tries is refused in Bash, PowerShell and
// Monitor alike. A marker outside Bash is refused too, since only Bash commands are rewritten. The host check reads the text of
// the command: it is a guard, not a sandbox. The hook asks the person before a rewritten command runs, and shows the command as
// the model wrote it.

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import { issueNonce, loadEntries, secretsDir } from './secret-store.mjs';

const MARKER = /\{\{omc-secret:([A-Z][A-Z0-9_]{1,63})\}\}/g;
const MARKER_START = /\{\{omc-secret:/;
const MARKER_STARTS = /\{\{omc-secret:/g;
// The package's binaries: its bin names, and the path of its bridge/cli.cjs. The lookbehind of MODEL_HOOK_ONLY accepts a slash or a
// backslash before the name, so a path needs no prefix of its own. Windows names are read without case; a shim may be a .ps1 file.
const OMC_BINARY = String.raw`(?:omc-cli|oh-my-claudecode|omc)(?:\.(?:cmd|exe|js|cjs|ps1))?|cli\.cjs`;
// The commands only the hook writes: the nonce read (`omc secret get`) and the wrapper of a protected marker (`omc secret proxy`
// with its command). `omc secret proxy doctor` is the person's diagnostic and stays allowed.
const MODEL_HOOK_ONLY = new RegExp(String.raw`(?<![\w.-])(?:${OMC_BINARY})\s+secret\s+(?:get\b|proxy\b(?!\s+doctor\b))`, 'i');
// A message flag: the quoted text after it is plain text, not a command (see commandWords).
const PLAIN_TEXT_BEFORE = /(?:^|\s)(?:-m|-am|--message|--body|--title)\s*$/;
const PIPE_AFTER = /\s*\|/y;
// The host of an http(s) URL: without scheme, userinfo, port or path.
const URL_HOST = /\bhttps?:\/\/(?:[^/\s"'`<>?#@]*@)?([^/\s"'`<>?#:]+)/gi;
// A shell command that names the secrets directory, its store or its CA: `.omc/secrets`, `$OMC_HOME/secrets`, `secrets/store.json`.
// It is read with one separator and without case (see separators): PowerShell and Windows paths use a backslash.
const STORE_NAMED_IN_SHELL = /\.omc\/secrets\b|OMC_HOME\}?\/secrets\b|secrets\/(?:store\.json|ca\b|egress\.jsonl)/i;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);
const STORE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob']);
const STORE_DENIED = '[SECRETS] the secret store is not read or changed by the agent: it holds every stored value. Use secret_list for the names, or ask the person to set a value.';
const HEREDOC_START = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s;&|<>()'"`]+))/y;
// Why a marker in this context is not replaced, by the context of shellContexts.
const MARKER_IN_CONTEXT = {
  single: 'is written inside single quotes, where it is not read: move the marker out of the quotes',
  comment: 'is in a comment, which the shell does not run: move the marker into the command',
  heredoc: 'is in a here-document, where markers are not replaced: write the marker on the command line, for example with printf',
  backtick: 'is inside backticks, where markers are not replaced: write the marker inside $(...) or outside the backticks',
};

/** True when the command holds a secret marker. */
export function hasSecretMarker(command) {
  return typeof command === 'string' && MARKER_START.test(command);
}

/** The refusal for a command the model wrote with `omc secret get` or `omc secret proxy` (not `doctor`), or null. */
export function denyModelSecretGet(command) {
  if (typeof command !== 'string' || !MODEL_HOOK_ONLY.test(commandWords(command))) return null;
  return '[SECRETS] omc secret get and omc secret proxy are run by the hook, never written by the model. Write {{omc-secret:NAME}} in the command instead.';
}

/** The host names of the http(s) URLs in a command, lowercased. */
export function hostsIn(command) {
  return [...command.matchAll(URL_HOST)].map((match) => match[1].toLowerCase());
}

// Single quotes around a string for sh: a quote inside it closes, escapes and reopens the quoting.
function shellQuote(text) {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

// The context of each character of a command, as sh reads it: 'bare', 'single' and 'double' quoting, 'backtick' (inside `...`),
// 'comment' (an unquoted # to the end of its line) and 'heredoc' (the body of a here-document). A command substitution, $(...),
// has quoting of its own: a quote inside it does not change the quoting around it. Returns an array indexed by character.
function shellContexts(command) {
  const n = command.length;
  const contexts = new Array(n);
  const frames = [{ kind: 'top', quote: 'bare', parens: 0 }];
  const heredocs = [];
  // `$(` opens a command substitution and `$((` an arithmetic expansion, whose << is a shift and not a here-document.
  const openSubstitution = (at, label) => {
    contexts[at + 1] = label;
    if (command[at + 2] === '(') {
      contexts[at + 2] = label;
      frames.push({ kind: 'arith', quote: 'bare', parens: 0 });
      return at + 3;
    }
    frames.push({ kind: 'sub', quote: 'bare', parens: 0 });
    return at + 2;
  };
  let i = 0;
  while (i < n) {
    const frame = frames[frames.length - 1];
    const ch = command[i];
    const label = frame.kind === 'backtick' && frame.quote !== 'single' ? 'backtick' : frame.quote;
    contexts[i] = label;
    if (frame.quote === 'single') {
      if (ch === "'") frame.quote = 'bare';
      i += 1;
    } else if (ch === '\\') {
      if (i + 1 < n) contexts[i + 1] = label;
      i += 2;
    } else if (ch === '`') {
      if (frame.kind === 'backtick') frames.pop();
      else frames.push({ kind: 'backtick', quote: 'bare', parens: 0 });
      i += 1;
    } else if (frame.quote === 'double') {
      if (ch === '"') {
        frame.quote = 'bare';
        i += 1;
      } else if (ch === '$' && command[i + 1] === '(') {
        i = openSubstitution(i, label);
      } else {
        i += 1;
      }
    } else if (ch === "'") {
      frame.quote = 'single';
      i += 1;
    } else if (ch === '"') {
      frame.quote = 'double';
      i += 1;
    } else if (ch === '$' && command[i + 1] === '(') {
      i = openSubstitution(i, label);
    } else if (ch === '(' && command[i + 1] === '(') {
      // A bare (( ... )) is an arithmetic command, where << is a shift.
      contexts[i + 1] = label;
      frames.push({ kind: 'arith', quote: 'bare', parens: 0 });
      i += 2;
    } else if (ch === '(') {
      frame.parens += 1;
      i += 1;
    } else if (ch === ')') {
      if (frame.parens > 0) frame.parens -= 1;
      else if (frame.kind === 'sub') frames.pop();
      else if (frame.kind === 'arith') {
        // The closing )) of an arithmetic expansion or command. A lone ) closes a bare subshell that began with ((.
        frames.pop();
        if (command[i + 1] === ')') {
          contexts[i + 1] = label;
          i += 1;
        }
      }
      i += 1;
    } else if (ch === '#' && (i === 0 || /[\s;&|()<>]/.test(command[i - 1]))) {
      let end = command.indexOf('\n', i);
      if (end === -1) end = n;
      contexts.fill('comment', i, end);
      i = end;
    } else if (ch === '<' && command[i + 1] === '<' && command[i + 2] === '<') {
      // A here-string: the word after the operator is read by the quoting branches, not as a here-document.
      contexts.fill(label, i, i + 3);
      i += 3;
    } else if (ch === '<' && command[i + 1] === '<' && frame.kind !== 'arith') {
      HEREDOC_START.lastIndex = i;
      const start = HEREDOC_START.exec(command);
      if (start) {
        heredocs.push({ delimiter: start[2] ?? start[3] ?? start[4], stripTabs: start[1] === '-' });
        contexts.fill(label, i, i + start[0].length);
        i += start[0].length;
      } else {
        i += 2;
      }
    } else if (ch === '\n') {
      i += 1;
      // The bodies of the here-documents opened on this line come next, each up to its delimiter line.
      while (heredocs.length > 0) {
        const { delimiter, stripTabs } = heredocs.shift();
        while (i < n) {
          let lineEnd = command.indexOf('\n', i);
          if (lineEnd === -1) lineEnd = n;
          const line = command.slice(i, lineEnd);
          const next = Math.min(lineEnd + 1, n);
          contexts.fill('heredoc', i, next);
          i = next;
          if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
        }
      }
    } else {
      i += 1;
    }
  }
  return contexts;
}

/**
 * Replaces the markers of a command. Returns null when the command has no marker; `{ command }` with every marker replaced;
 * or `{ deny }` with the reason, when a marker is malformed, names no stored secret, sits where the shell does not replace it
 * (single quotes, a comment, a here-document, backticks), or names a secret the command may not use.
 *
 * An env marker becomes a nonce read: `$(omc secret get NAME --nonce N)` inside double quotes, `"$(...)"` where it stands bare. A
 * protected marker becomes the variable `${NAME}`, and the whole command runs under
 * `omc secret proxy --names NAME -- bash -c '<command>'`, which starts the egress proxy for that command only. The host text check
 * applies to env secrets only: the proxy checks the host of every request for a protected secret.
 */
export function rewriteSecretCommand(command, { dir = secretsDir(), now = Date.now() } = {}) {
  if (!hasSecretMarker(command)) return null;
  const matches = [...command.matchAll(MARKER)];
  if ((command.match(MARKER_STARTS) ?? []).length !== matches.length) {
    return { deny: '[SECRETS] a secret marker is {{omc-secret:NAME}} with NAME in capitals, for example {{omc-secret:STRIPE_KEY}}' };
  }
  const entries = new Map(loadEntries(dir).map((entry) => [entry.name, entry]));
  const names = [...new Set(matches.map((match) => match[1]))];
  const hosts = hostsIn(command);
  for (const name of names) {
    const entry = entries.get(name);
    if (!entry) return { deny: `[SECRETS] no secret named ${name}: the person stores it with omc secret set ${name}` };
    if (entry.kind === 'protected') {
      if (entry.allowedHosts.length === 0) return { deny: `[SECRETS] ${name} has no allowed host, so no request could carry it` };
      continue;
    }
    if (entry.allowedHosts.length === 0) continue;
    if (hosts.length === 0) {
      return { deny: `[SECRETS] ${name} is limited to allowed hosts (${entry.allowedHosts.join(', ')}) and the command names none` };
    }
    const outside = hosts.filter((host) => !entry.allowedHosts.includes(host));
    if (outside.length > 0) {
      return { deny: `[SECRETS] ${name} may not be sent to ${outside.join(', ')}: allowed hosts are ${entry.allowedHosts.join(', ')}` };
    }
  }
  const contexts = shellContexts(command);
  for (const match of matches) {
    const reason = MARKER_IN_CONTEXT[contexts[match.index]];
    if (reason) return { deny: `[SECRETS] ${match[1]} ${reason}` };
  }
  const protectedNames = names.filter((name) => entries.get(name).kind === 'protected');
  const replaced = command.replace(MARKER, (_, name, offset) => {
    if (entries.get(name).kind === 'protected') return `\${${name}}`;
    const read = `$(omc secret get ${name} --nonce ${issueNonce(dir, name, now)})`;
    return contexts[offset] === 'double' ? read : `"${read}"`;
  });
  if (protectedNames.length === 0) return { command: replaced };
  return { command: `omc secret proxy --names ${protectedNames.join(',')} -- bash -c ${shellQuote(replaced)}` };
}

// The words a shell runs, for the check of a model command. Quotes are removed. A quoted run is blanked when it is plain text: the
// message of a commit (-m, --message, --body, --title) that no pipe takes. Every other quoted run stays, so `bash -c "omc secret
// proxy ..."` and a substitution inside quotes are refused like the bare command. The command is read without its quotes, so a
// quoted word ("omc") and a path with spaces inside its quotes still match.
function commandWords(command) {
  const contexts = shellContexts(command);
  let words = '';
  let i = 0;
  while (i < command.length) {
    const context = contexts[i];
    if (context !== 'single' && context !== 'double') {
      words += command[i] === '"' || command[i] === "'" ? '' : command[i];
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < command.length && contexts[end] === context) end += 1;
    const body = command.slice(i, end).replace(/["']$/, '');
    const before = command.slice(Math.max(0, i - 64), i).replace(/["']$/, '');
    PIPE_AFTER.lastIndex = end;
    const plainText = /\s/.test(body) && PLAIN_TEXT_BEFORE.test(before) && !PIPE_AFTER.test(command);
    words += plainText ? ' ' : command.slice(i, end).replace(/["']/g, '');
    i = end;
  }
  return words;
}

// An absolute path of a tool argument: `~` expanded, relative paths taken from the session directory, symbolic links followed.
function canonical(path, base) {
  const expanded = path === '~' || path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path;
  const absolute = resolve(base, expanded);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function within(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

// A shell command with one separator: PowerShell and Windows paths write a backslash where POSIX shells write a slash.
const separators = (text) => text.replace(/[\\/]+/g, '/');

/**
 * The refusal for a call that reads, searches or changes the secret store, or for a shell command (Bash, PowerShell or Monitor)
 * that names it, or null. The store holds every value in plain text, so the agent's file tools may not reach it (a Grep whose
 * search root contains it is refused too). The shell check reads the text of the command: it is a guard, not a sandbox.
 */
export function secretStoreDenial(toolName, toolInput, { dir = secretsDir(), cwd = process.cwd() } = {}) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (SHELL_TOOLS.has(toolName)) {
    const command = separators(typeof input.command === 'string' ? input.command : '');
    const storeDir = separators(resolve(dir));
    return STORE_NAMED_IN_SHELL.test(command) || command.toLowerCase().includes(storeDir.toLowerCase()) ? STORE_DENIED : null;
  }
  if (!STORE_TOOLS.has(toolName) && !SEARCH_TOOLS.has(toolName)) return null;
  const root = canonical(dir, cwd);
  if (STORE_TOOLS.has(toolName)) {
    const file = input.file_path ?? input.notebook_path ?? input.path;
    return typeof file === 'string' && within(canonical(file, cwd), root) ? STORE_DENIED : null;
  }
  const scope = canonical(typeof input.path === 'string' ? input.path : cwd, cwd);
  return within(root, scope) || within(scope, root) ? STORE_DENIED : null;
}
