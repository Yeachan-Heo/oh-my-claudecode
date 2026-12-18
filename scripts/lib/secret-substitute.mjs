// Secret markers in a Bash command (OMC_ENABLE_TOOLS=secrets). The model writes {{omc-secret:NAME}}; the PreToolUse hook
// replaces it in the command it runs, as the last step before the output. An env secret becomes a read through
// `omc secret get NAME --nonce N`: the nonce is one use and valid for 60 seconds. The model cannot write that read itself, and a
// command that tries is refused. A 1Password item is read the same way, but its policy is checked first and every decision is
// audited (secret-audit.mjs). The host check reads the text of the command: it is a guard, not a sandbox.

import { recordAudit } from './secret-audit.mjs';
import { grantActive, issueNonce, loadEntries, secretsDir } from './secret-store.mjs';

const MARKER = /\{\{omc-secret:([A-Z][A-Z0-9_]{1,63})\}\}/g;
const MARKER_START = /\{\{omc-secret:/;
const MODEL_SECRET_GET = /\bomc\s+secret\s+get\b/;
// The host of an http(s) URL: without scheme, userinfo, port or path.
const URL_HOST = /\bhttps?:\/\/(?:[^/\s"'`<>?#@]*@)?([^/\s"'`<>?#:]+)/gi;

/** True when the command holds a secret marker. */
export function hasSecretMarker(command) {
  return typeof command === 'string' && MARKER_START.test(command);
}

/** The refusal for a command the model wrote with `omc secret get`, or null. */
export function denyModelSecretGet(command) {
  if (typeof command !== 'string' || !MODEL_SECRET_GET.test(command)) return null;
  return '[SECRETS] omc secret get is run by the hook, never written by the model. Write {{omc-secret:NAME}} in the command instead.';
}

/** The host names of the http(s) URLs in a command, lowercased. */
export function hostsIn(command) {
  return [...command.matchAll(URL_HOST)].map((match) => match[1].toLowerCase());
}

// Single quotes around a string for sh: a quote inside it closes, escapes and reopens the quoting.
function shellQuote(text) {
  return `'${text.replace(/'/g, `'\\''`)}'`;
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
 * or `{ deny }` with the reason, when a marker names no stored secret, a secret the command may not use, or a 1Password item
 * whose policy refuses it.
 *
 * An env marker becomes a nonce read. A protected marker becomes the variable `$NAME`, and the whole command runs under
 * `omc secret proxy --names NAME -- bash -c '<command>'`, which starts the egress proxy for that command only. The host text check
 * applies to env secrets and 1Password items only: the proxy checks the host of every request for a protected secret.
 */
export function rewriteSecretCommand(command, { dir = secretsDir(), now = Date.now() } = {}) {
  if (!hasSecretMarker(command)) return null;
  const entries = new Map(loadEntries(dir).map((entry) => [entry.name, entry]));
  const names = [...new Set([...command.matchAll(MARKER)].map((match) => match[1]))];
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
  // A use of a 1Password item is audited before the command is rewritten; without the row the use does not happen.
  for (const { name, reason } of allowed) {
    try {
      recordAudit(dir, { name, decision: 'allow', reason }, now);
    } catch {
      return { deny: `[SECRETS] ${name} is not used: the audit log cannot be written` };
    }
  }
  const protectedNames = names.filter((name) => entries.get(name).kind === 'protected');
  const replaced = command.replace(MARKER, (_, name) => (entries.get(name).kind === 'protected'
    ? `$${name}`
    : `"$(omc secret get ${name} --nonce ${issueNonce(dir, name, now)})"`));
  if (protectedNames.length === 0) return { command: replaced };
  return { command: `omc secret proxy --names ${protectedNames.join(',')} -- bash -c ${shellQuote(replaced)}` };
}
