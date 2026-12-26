// Secret markers in a shell command (OMC_ENABLE_TOOLS=secrets). The model writes {{omc-secret:NAME}}; the PreToolUse hook
// replaces it in the Bash command it runs, as the last step before the output. An env secret becomes a read through
// `omc secret get NAME --nonce N`: the nonce is one use and valid for ten minutes. The model cannot write that read, or the
// `omc secret proxy` wrapper of a protected marker, itself: a shell command that tries is refused in Bash, PowerShell and
// Monitor alike. A marker outside Bash is refused too, since only Bash commands are rewritten. The host check reads the text of
// the command: it is a guard, not a sandbox. The hook asks the person before a rewritten command runs, and shows the command as
// the model wrote it. A 1Password item is read the same way, but its policy is checked first and every decision is audited
// (secret-audit.mjs).

import { readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { recordAudit } from './secret-audit.mjs';
import { grantActive, issueNonce, loadEntries, secretsDir } from './secret-store.mjs';
import { patchTargetsOf, patchWriterRoot } from './patch-targets.mjs';
import { editFileTargets, isEditFileTool } from './edit-file-targets.mjs';

const MARKER = /\{\{omc-secret:([A-Z][A-Z0-9_]{1,63})\}\}/g;
const MARKER_START = /\{\{omc-secret:/;
const MARKER_STARTS = /\{\{omc-secret:/g;
// The package's binaries: its bin names, and the path of its bridge/cli.cjs. The lookbehind of MODEL_HOOK_ONLY accepts a slash or a
// backslash before the name, so a path needs no prefix of its own. Windows names are read without case; a shim may be a .ps1 file.
const OMC_BINARY = String.raw`(?:omc-cli|oh-my-claudecode|omc)(?:\.(?:cmd|exe|js|cjs|ps1))?|cli\.cjs`;
// The commands only the hook writes: the nonce read (`omc secret get`) and the wrapper of a protected marker (`omc secret proxy`
// with its command). `omc secret proxy doctor` is the person's diagnostic and stays allowed. The commands the person runs on a
// terminal (`set`, `op`, `approve`, `delete`) are refused as well: a model that writes `approve` could lift its own deny policy.
// The check reads the text of the command: it is a guard for the plain cases, not a sandbox.
const MODEL_HOOK_ONLY = new RegExp(String.raw`(?<![\w.-])(?:${OMC_BINARY})\s+secret\s+(?:get\b|proxy\b(?!\s+doctor\b)|(?:set|op|approve|delete)\b)`, 'i');
// The host of an http(s) URL: without scheme, userinfo, port or path.
const URL_HOST = /\bhttps?:\/\/(?:[^/\s"'`<>?#@]*@)?([^/\s"'`<>?#:]+)/gi;
// A shell command that names the secrets directory, its store or its CA: `.omc/secrets`, `$OMC_HOME/secrets`, `secrets/store.json`.
// It is read with one separator and without case (see separators): PowerShell and Windows paths use a backslash.
const STORE_NAMED_IN_SHELL = /\.omc\/secrets\b|OMC_HOME\}?\/secrets\b|secrets\/(?:store\.json|ca\b|egress\.jsonl|op-token)/i;
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor']);
const STORE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob']);
// The MCP tools (any server prefix) that open the file at their `path` (conflict_list and conflict_resolve too, and ctx_compress,
// which reads the file at `path`); jq_query, which reads
// the JSON file at `file`; test_report_import, which reads the report at `relativePath`; the patch tool and edit_file, whose files are
// named in their input text; and the tools that take a folder: artifact_publish publishes the folder at `dir`, repo_map reads the folder at `path`.
const FILE_TOOLS = /(^|__)(text_read|text_edit|archive_read|sqlite_read|binary_open|telegram_send_file|conflict_list|conflict_resolve|ctx_compress)$/;
const JQ_TOOLS = /(^|__)jq_query$/;
const REPORT_IMPORT_TOOLS = /(^|__)test_report_import$/;
const PATCH_TOOLS = /(^|__)apply_patch$/;
const FOLDER_TOOLS = /(^|__)(artifact_publish|repo_map|store_add)$/;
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
  if (typeof command !== 'string' || !commandWordForms(command).some((form) => MODEL_HOOK_ONLY.test(form))) return null;
  return '[SECRETS] omc secret get and omc secret proxy are run by the hook, never written by the model. Write {{omc-secret:NAME}} in the command instead. omc secret op and approve are run by the person on a terminal; omc secret set and delete are for the person too. Text that only names these commands, such as a commit message, goes in a file: pass the file, for example git commit -F <file>.';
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
      frames.push({ kind: 'arith', opener: 'dollar', quote: 'bare', parens: 0 });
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
      frames.push({ kind: 'arith', opener: 'bare', quote: 'bare', parens: 0 });
      i += 2;
    } else if (ch === '(') {
      frame.parens += 1;
      i += 1;
    } else if (ch === ')') {
      if (frame.parens > 0) frame.parens -= 1;
      else if (frame.kind === 'sub') frames.pop();
      else if (frame.kind === 'arith') {
        if (command[i + 1] === ')') {
          // The closing )) of an arithmetic expansion or command.
          frames.pop();
          contexts[i + 1] = label;
          i += 1;
        } else if (frame.opener === 'dollar') {
          // A lone ) after $(( : the expansion was $( with a subshell (, which this ) closes.
          frame.kind = 'sub';
        } else {
          // A lone ) after a bare (( : the first ( stays open in the frame around it, and this ) closes the second.
          frames.pop();
          frames[frames.length - 1].parens += 1;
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

// The shell variable that holds the value of a 1Password item for one command.
function opVariable(name) {
  return `OMC_OP_${name}`;
}

// The shell variable that holds the value of an env secret for one command, read before the command like a 1Password item.
function envVariable(name) {
  return `OMC_SECRET_${name}`;
}

// The decision of a 1Password item's policy at `now`: allow, or deny / pending with the reason the audit log keeps.
function opVerdict(entry, now) {
  if (entry.policy === 'deny') return { decision: 'deny', reason: 'policy deny' };
  if (entry.policy === 'approve' && !grantActive(entry, now)) return { decision: 'pending', reason: 'no grant' };
  return { decision: 'allow', reason: entry.policy === 'approve' ? 'grant' : 'policy auto' };
}

function opDenial(name, decision) {
  return decision === 'deny'
    ? `[SECRETS] ${name} is set to deny: no command may use it`
    : `[SECRETS] ${name} needs approval: the person runs omc secret approve ${name}`;
}

// The refusal of a stored value whose allowedHosts do not cover the hosts of the command, or null.
function hostDenial(name, entry, hosts) {
  if (entry.allowedHosts.length === 0) return null;
  if (hosts.length === 0) {
    return `[SECRETS] ${name} is limited to allowed hosts (${entry.allowedHosts.join(', ')}) and the command names none`;
  }
  const outside = hosts.filter((host) => !entry.allowedHosts.includes(host));
  if (outside.length > 0) {
    return `[SECRETS] ${name} may not be sent to ${outside.join(', ')}: allowed hosts are ${entry.allowedHosts.join(', ')}`;
  }
  return null;
}

// A refused 1Password item is audited. The refusal stands even when the row cannot be written: a refusal is the safe outcome.
function refuseOp(dir, name, decision, reason, message, now) {
  try {
    recordAudit(dir, { name, decision, reason }, now);
  } catch {
    // No row: the refusal is the same.
  }
  return { deny: message };
}

/**
 * Replaces the markers of a command. Returns null when the command has no marker; `{ command }` with every marker replaced;
 * or `{ deny }` with the reason, when a marker is malformed, names no stored secret, sits where the shell does not replace it
 * (single quotes, a comment, a here-document, backticks), names a secret the command may not use, or a 1Password item whose
 * policy refuses it.
 *
 * An env marker becomes the variable `${OMC_SECRET_NAME}`, quoted where it stands bare. A protected marker becomes the variable
 * `${NAME}`, and the whole command runs under
 * `omc secret proxy --names NAME -- bash -c '<command>'`, which starts the egress proxy for that command only. The host text check
 * applies to env secrets and 1Password items only: the proxy checks the host of every request for a protected secret.
 *
 * The reads of env secrets and 1Password items run before the command, each into its variable:
 * `OMC_SECRET_NAME="$(omc secret get NAME --nonce N)" && OMC_OP_NAME="$(omc secret get NAME --nonce N)" && { <command> }`.
 * A read that fails stops the command; an empty substitution would run it with an empty value.
 */
export function rewriteSecretCommand(command, { dir = secretsDir(), now = Date.now() } = {}) {
  if (!hasSecretMarker(command)) return null;
  // verify-pr runs the code of another person's PR; a value substituted into its command line would reach that code. The check reads every
  // form of commandWordForms, so verify-"pr" and verify\-pr are refused too. A word that only contains the name (feat/verify-pr, src/features/verify-pr/)
  // is not the command, and the lookarounds leave it alone.
  if (commandWordForms(command).some((form) => /(?<![\w./-])verify-pr(?![\w./-])/.test(form))) return { deny: '[SECRETS] a command that names verify-pr takes no secret marker: the PR code would receive the value' };
  const matches = [...command.matchAll(MARKER)];
  if ((command.match(MARKER_STARTS) ?? []).length !== matches.length) {
    return { deny: '[SECRETS] a secret marker is {{omc-secret:NAME}} with NAME in capitals, for example {{omc-secret:STRIPE_KEY}}' };
  }
  const entries = new Map(loadEntries(dir).map((entry) => [entry.name, entry]));
  const names = [...new Set(matches.map((match) => match[1]))];
  const hosts = hostsIn(command);
  const allowed = [];
  for (const name of names) {
    const entry = entries.get(name);
    if (!entry) return { deny: `[SECRETS] no secret named ${name}: the person stores it with omc secret set ${name}` };
    if (entry.source === 'op') {
      const verdict = opVerdict(entry, now);
      if (verdict.decision !== 'allow') {
        return refuseOp(dir, name, verdict.decision, verdict.reason, opDenial(name, verdict.decision), now);
      }
      const denial = hostDenial(name, entry, hosts);
      if (denial) return refuseOp(dir, name, 'deny', 'host not in allowedHosts', denial, now);
      allowed.push({ name, reason: verdict.reason });
      continue;
    }
    if (entry.kind === 'protected') {
      if (entry.allowedHosts.length === 0) return { deny: `[SECRETS] ${name} has no allowed host, so no request could carry it` };
      continue;
    }
    const denial = hostDenial(name, entry, hosts);
    if (denial) return { deny: denial };
  }
  const contexts = shellContexts(command);
  for (const match of matches) {
    const reason = MARKER_IN_CONTEXT[contexts[match.index]];
    if (reason) return { deny: `[SECRETS] ${match[1]} ${reason}` };
  }
  // A use of a 1Password item is audited before the command is rewritten; without the row the use does not happen.
  for (const { name, reason } of allowed) {
    try {
      recordAudit(dir, { name, decision: 'allow', reason }, now);
    } catch {
      return { deny: `[SECRETS] ${name} is not used: the audit log cannot be written` };
    }
  }
  const isProtected = (name) => entries.get(name).source !== 'op' && entries.get(name).kind === 'protected';
  const protectedNames = names.filter(isProtected);
  const readNames = names.filter((name) => !isProtected(name));
  const variableOf = (name) => (entries.get(name).source === 'op' ? opVariable(name) : envVariable(name));
  const replaced = command.replace(MARKER, (_, name, offset) => {
    if (isProtected(name)) return `\${${name}}`;
    const variable = `\${${variableOf(name)}}`;
    return contexts[offset] === 'double' ? variable : `"${variable}"`;
  });
  const reads = readNames.map((name) => `${variableOf(name)}="$(omc secret get ${name} --nonce ${issueNonce(dir, name, now)})"`);
  const body = reads.length === 0 ? replaced : `${reads.join(' && ')} && {\n${replaced}\n}`;
  if (protectedNames.length === 0) return { command: body };
  return { command: `omc secret proxy --names ${protectedNames.join(',')} -- bash -c ${shellQuote(body)}` };
}

// The command a protected marker's wrapper runs: `omc secret proxy --names NAMES -- bash -c '<command>'`, the command quoted as
// rewriteSecretCommand quotes it (each quote written as '\''). Returns that command, or the text unchanged when it is no such wrapper.
const PROXY_WRAPPER = new RegExp(String.raw`^\s*(?:${OMC_BINARY})\s+secret\s+proxy\s+--names\s+\S+\s+--\s+bash\s+-c\s+'((?:[^']|'\\'')*)'\s*$`, 'i');

export function unwrapSecretProxy(command) {
  const match = PROXY_WRAPPER.exec(command);
  return match ? match[1].replace(/'\\''/g, "'") : command;
}

// The words a shell runs, for the check of a model command, in three forms: the quotes and apostrophes are removed, or the quotes,
// apostrophes and backticks are removed, so "omc" and a backtick inside a word read as the bare command; or the line continuations
// are joined and the backslash escapes resolved (o\mc and omc s\ecret read as omc and secret), with the quotes, apostrophes and
// backticks removed (`o\mc se``cret` reads as omc secret). A backslash
// before a space stays, since the shell reads it as one word. A check that matches any form refuses the command. Quoted text is not
// exempt: a commit message that names these commands is refused too.
function commandWordForms(command) {
  return [
    command.replace(/["']/g, ''),
    command.replace(/["'`]/g, ''),
    command.replace(/\\\r?\n/g, '').replace(/\\(?=\S)/g, '').replace(/["'`]/g, ''),
  ];
}

// The command as the model wrote it. The rewrite (rewriteSecretCommand) reads each env or 1Password value into a variable before the
// command (`OMC_SECRET_NAME="$(omc secret get NAME --nonce N)" && {` ... `}`), writes the variable where the model wrote the marker,
// quotes it where the marker stood bare, and wraps a protected marker's command in the proxy wrapper with `${NAME}`. Here the reads
// and the wrapper are taken off, the variables read as markers again and a quoted marker reads without the quotes. A nonce changes on
// every rewrite, so no signature may contain it. Text that is no rewritten command is returned as it is. PreToolUse sees the command
// as written, PostToolUse the rewritten one: both take their signature from this text.
const READS_WRAPPER = /^((?:OMC_(?:SECRET|OP)_[A-Z][A-Z0-9_]{1,63}="\$\(omc secret get [A-Z][A-Z0-9_]{1,63} --nonce [^\s)]+\)" && )+)\{\n([\s\S]*)\n\}$/;
const READ_VARIABLE = /(OMC_(?:SECRET|OP)_[A-Z][A-Z0-9_]{1,63})="\$\(omc secret get ([A-Z][A-Z0-9_]{1,63}) /g;
const QUOTED_MARKER = /"(\{\{omc-secret:[A-Z][A-Z0-9_]{1,63}\}\})"/g;
const SHELL_VARIABLE = /\$\{([A-Z][A-Z0-9_]*)\}/g;

export function commandAsWritten(command) {
  if (typeof command !== 'string') return command;
  let text = command;
  // The variables that stand for a marker: the protected names of the proxy wrapper and the variables of the reads.
  const markers = new Map();
  const inner = unwrapSecretProxy(command);
  if (inner !== command) {
    for (const name of (/--names\s+(\S+)/.exec(command)?.[1] ?? '').split(',')) markers.set(name, name);
    text = inner;
  }
  const reads = READS_WRAPPER.exec(text);
  if (reads) {
    for (const [, variable, name] of reads[1].matchAll(READ_VARIABLE)) markers.set(variable, name);
    text = reads[2];
  }
  return text
    .replace(SHELL_VARIABLE, (whole, variable) => (markers.has(variable) ? `{{omc-secret:${markers.get(variable)}}}` : whole))
    .replace(QUOTED_MARKER, '$1');
}

// The links one walk may follow. A loop or a longer chain is not walked: past this many, walkPath returns null, and touchesStore refuses it.
const MAX_SYMLINK_HOPS = 40;
// The separators of a path: a backslash separates only on Windows.
const PATH_SEPARATORS = sep === '\\' ? /[\\/]+/ : /\/+/;

// The absolute readings of a tool argument: `~` expanded, a relative path taken from `base` (the session directory or the writer's root).
// The first reading removes the `..` from the text before any link is followed, as the tools that normalize a path read it. The second
// is the kernel's walk, where a `..` climbs from the real directory reached so far. With to-store a link to the store folder,
// to-store/../secrets/store.json is the store in the second reading only. A path is refused when either reading lands in the store.
function canonical(path, base) {
  const expanded = path === '~' || path.startsWith('~/') ? `${homedir()}${path.slice(1)}` : path;
  const whole = isAbsolute(expanded) ? expanded : `${base}${sep}${expanded}`;
  return [walkPath(resolve(base, expanded)), walkPath(whole)];
}

// A path walked the way the kernel walks it, part by part: a `..` climbs from the directory reached so far, a symbolic link is followed
// to its target and walked the same way, and a dangling link is followed too, so a write through it creates the target. A part that does
// not exist yet is kept, so a write to it lands where it lands. Returns null when the walk meets more than MAX_SYMLINK_HOPS links.
function walkPath(path) {
  const { root } = parse(path);
  const pending = path.slice(root.length).split(PATH_SEPARATORS);
  let current = root;
  let hops = 0;
  while (pending.length > 0) {
    const part = pending.shift();
    if (part === '' || part === '.') continue;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const link = readLinkOrNull(join(current, part));
    if (link === null) {
      current = join(current, part);
      continue;
    }
    if (hops >= MAX_SYMLINK_HOPS) return null;
    hops += 1;
    const linkRoot = parse(link).root;
    // A target from the root without a drive letter (`\Users\u` on Windows) stays on the drive of the directory that holds the link.
    if (linkRoot !== '') current = resolve(current, linkRoot);
    pending.unshift(...link.slice(linkRoot.length).split(PATH_SEPARATORS));
  }
  return current;
}

function readLinkOrNull(path) {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

function within(child, parent) {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

// True when a reading of a tool path and a reading of the store overlap: the path is the store or lies in it or, with `holds`, the path
// is a folder that holds the store. A null reading or root is a walk that ran out of links, its place unknown: it counts as a hit.
function touchesStore(readings, roots, holds) {
  if (readings.includes(null) || roots.includes(null)) return true;
  return readings.some((reading) => roots.some((root) => within(reading, root) || (holds && within(root, reading))));
}

// A shell command with one separator: PowerShell and Windows paths write a backslash where POSIX shells write a slash.
const separators = (text) => text.replace(/[\\/]+/g, '/');

/**
 * The refusal for a call that reads, searches or changes the secret store, or for a shell command (Bash, PowerShell or Monitor)
 * that names it, or null. The store holds every value in plain text, so the agent's file tools may not reach it (a Grep whose
 * search root contains it is refused too; so are the MCP tools that open a file or folder, and the files of a patch or edit_file call). The shell check
 * reads the text of the command: it is a guard, not a sandbox.
 */
export function secretStoreDenial(toolName, toolInput, { dir = secretsDir(), cwd = process.cwd() } = {}) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (SHELL_TOOLS.has(toolName)) {
    const command = separators(typeof input.command === 'string' ? input.command : '');
    const storeDir = separators(resolve(dir));
    return STORE_NAMED_IN_SHELL.test(command) || command.toLowerCase().includes(storeDir.toLowerCase()) ? STORE_DENIED : null;
  }
  const roots = canonical(dir, cwd);
  if (STORE_TOOLS.has(toolName)) {
    const file = input.file_path ?? input.notebook_path ?? input.path;
    return typeof file === 'string' && touchesStore(canonical(file, cwd), roots, false) ? STORE_DENIED : null;
  }
  if (SEARCH_TOOLS.has(toolName)) {
    return touchesStore(canonical(typeof input.path === 'string' ? input.path : cwd, cwd), roots, true) ? STORE_DENIED : null;
  }
  return mcpStoreDenial(toolName, input, roots, cwd);
}

// The store as the MCP tools reach it, from the paths each names. Relative paths resolve from the session directory and from the
// writer's root (patchWriterRoot), the two places a tool may resolve them, so a path that lands in the store from either is refused.
function mcpStoreDenial(toolName, input, roots, cwd) {
  const namesPaths = PATCH_TOOLS.test(toolName) || isEditFileTool(toolName) || FILE_TOOLS.test(toolName) || JQ_TOOLS.test(toolName)
    || REPORT_IMPORT_TOOLS.test(toolName) || FOLDER_TOOLS.test(toolName);
  if (!namesPaths) return null;
  const bases = [cwd, patchWriterRoot(cwd)];
  const inStore = (target) => typeof target === 'string' && bases.some((base) => touchesStore(canonical(target, base), roots, false));
  if (PATCH_TOOLS.test(toolName)) return patchTargetsOf(input).some(inStore) ? STORE_DENIED : null;
  if (isEditFileTool(toolName)) return editFileTargets(input.input).some(inStore) ? STORE_DENIED : null;
  if (FILE_TOOLS.test(toolName)) return inStore(input.path) ? STORE_DENIED : null;
  if (JQ_TOOLS.test(toolName)) return inStore(input.file) ? STORE_DENIED : null;
  if (REPORT_IMPORT_TOOLS.test(toolName)) return inStore(input.relativePath) ? STORE_DENIED : null;
  const folder = input.dir ?? input.path;
  return typeof folder === 'string' && bases.some((base) => touchesStore(canonical(folder, base), roots, true)) ? STORE_DENIED : null;
}
