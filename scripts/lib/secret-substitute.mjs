// Secret markers in a Bash command (OMC_ENABLE_TOOLS=secrets). The model writes {{omc-secret:NAME}}; the PreToolUse hook
// replaces it in the command it runs, as the last step before the output. An env secret becomes a read through
// `omc secret get NAME --nonce N`: the nonce is one use and valid for ten minutes. The model cannot write that read, or the
// `omc secret proxy` wrapper of a protected marker, itself: a command that tries is refused. The host check reads the text of the command: it is a guard, not a sandbox. The hook asks the
// person before a rewritten command runs, and shows the command as the model wrote it. A 1Password item is read the same way, but its
// policy is checked first and every decision is audited (secret-audit.mjs).

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import { recordAudit } from './secret-audit.mjs';
import { grantActive, issueNonce, loadEntries, secretsDir } from './secret-store.mjs';

const MARKER = /\{\{omc-secret:([A-Z][A-Z0-9_]{1,63})\}\}/g;
const MARKER_START = /\{\{omc-secret:/;
const MARKER_STARTS = /\{\{omc-secret:/g;
// The commands only the hook writes: the nonce read (`omc secret get`) and the wrapper of a protected marker (`omc secret proxy`
// with its command). `omc secret proxy doctor` is the person's diagnostic and stays allowed. The commands the person runs on a
// person runs (`set`, `op`, `approve`, `delete`) are refused as well: a model that writes `approve` could lift its own deny policy.
// The check reads the text of the command: a quoted or wrapped spelling is not caught, so it is a guard for the plain case.
const MODEL_HOOK_ONLY = /\bomc\s+secret\s+(?:get\b|proxy\b(?!\s+doctor\b)|(?:set|op|approve|delete)\b)/;
// The host of an http(s) URL: without scheme, userinfo, port or path.
const URL_HOST = /\bhttps?:\/\/(?:[^/\s"'`<>?#@]*@)?([^/\s"'`<>?#:]+)/gi;
// A Bash command that names the secrets directory, its store or its CA: `.omc/secrets`, `$OMC_HOME/secrets`, `secrets/store.json`.
const STORE_NAMED_IN_BASH = /\.omc\/secrets\b|OMC_HOME\}?\/secrets\b|secrets\/(?:store\.json|ca\b|egress\.jsonl|op-token)/;
const STORE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob']);
const STORE_DENIED = '[SECRETS] the secret store is not read or changed by the agent: it holds every stored value. Use secret_list for the names, or ask the person to set a value.';

/** True when the command holds a secret marker. */
export function hasSecretMarker(command) {
  return typeof command === 'string' && MARKER_START.test(command);
}

/** The refusal for a command the model wrote with `omc secret get` or `omc secret proxy` (not `doctor`), or null. */
export function denyModelSecretGet(command) {
  if (typeof command !== 'string' || !MODEL_HOOK_ONLY.test(command)) return null;
  return '[SECRETS] omc secret get and omc secret proxy are run by the hook, never written by the model. Write {{omc-secret:NAME}} in the command instead. omc secret op and approve are run by the person on a terminal; omc secret set and delete are for the person too.';
}

/** The host names of the http(s) URLs in a command, lowercased. */
export function hostsIn(command) {
  return [...command.matchAll(URL_HOST)].map((match) => match[1].toLowerCase());
}

// Single quotes around a string for sh: a quote inside it closes, escapes and reopens the quoting.
function shellQuote(text) {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

// The quoting at a position of a command: 'single', 'double' or 'bare'. A backslash escapes the next character outside single quotes.
function quotingAt(command, index) {
  let state = 'bare';
  for (let i = 0; i < index; i += 1) {
    const ch = command[i];
    if (state === 'single') {
      if (ch === "'") state = 'bare';
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (state === 'double') {
      if (ch === '"') state = 'bare';
    } else if (ch === "'") {
      state = 'single';
    } else if (ch === '"') {
      state = 'double';
    }
  }
  return state;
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
 * or `{ deny }` with the reason, when a marker is malformed, names no stored secret, sits in single quotes, or names a secret the
 * command may not use, or a 1Password item whose policy refuses it.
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
  // A marker in single quotes is refused before any row is written: it would not be read, so no use happens.
  for (const match of matches) {
    if (quotingAt(command, match.index) === 'single') {
      return { deny: `[SECRETS] ${match[1]} is written inside single quotes, where it is not read: move the marker out of the quotes` };
    }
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
  const replaced = command.replace(MARKER, (_, name, offset, whole) => {
    if (isProtected(name)) return `\${${name}}`;
    const variable = `\${${variableOf(name)}}`;
    return quotingAt(whole, offset) === 'double' ? variable : `"${variable}"`;
  });
  const reads = readNames.map((name) => `${variableOf(name)}="$(omc secret get ${name} --nonce ${issueNonce(dir, name, now)})"`);
  const body = reads.length === 0 ? replaced : `${reads.join(' && ')} && {\n${replaced}\n}`;
  if (protectedNames.length === 0) return { command: body };
  return { command: `omc secret proxy --names ${protectedNames.join(',')} -- bash -c ${shellQuote(body)}` };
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

/**
 * The refusal for a call that reads, searches or changes the secret store, or for a Bash command that names it, or null. The
 * store holds every value in plain text, so the agent's file tools may not reach it (a Grep whose search root contains it is
 * refused too). The Bash check reads the text of the command: it is a guard, not a sandbox.
 */
export function secretStoreDenial(toolName, toolInput, { dir = secretsDir(), cwd = process.cwd() } = {}) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (toolName === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : '';
    if (command.includes(resolve(dir)) || STORE_NAMED_IN_BASH.test(command)) return STORE_DENIED;
    return null;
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
