// Secret markers in a Bash command (OMC_ENABLE_TOOLS=secrets). The model writes {{omc-secret:NAME}}; the PreToolUse hook
// replaces it in the command it runs, as the last step before the output. An env secret becomes a read through
// `omc secret get NAME --nonce N`: the nonce is one use and valid for 60 seconds. The model cannot write that read itself, and a
// command that tries is refused. The host check reads the text of the command: it is a guard, not a sandbox.

import { issueNonce, loadEntries, secretsDir } from './secret-store.mjs';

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

/**
 * Replaces the markers of a command. Returns null when the command has no marker; `{ command }` with every marker replaced;
 * or `{ deny }` with the reason, when a marker names no stored secret, a secret the command may not use, or a kind that is not
 * available. Each replacement issues its own nonce.
 */
export function rewriteSecretCommand(command, { dir = secretsDir(), now = Date.now() } = {}) {
  if (!hasSecretMarker(command)) return null;
  const entries = new Map(loadEntries(dir).map((entry) => [entry.name, entry]));
  const names = [...new Set([...command.matchAll(MARKER)].map((match) => match[1]))];
  const hosts = hostsIn(command);
  for (const name of names) {
    const entry = entries.get(name);
    if (!entry) return { deny: `[SECRETS] no secret named ${name}: the person stores it with omc secret set ${name}` };
    if (entry.kind !== 'env') return { deny: `[SECRETS] ${name} is a protected secret, which this build does not run yet` };
    if (entry.allowedHosts.length === 0) continue;
    if (hosts.length === 0) {
      return { deny: `[SECRETS] ${name} is limited to allowed hosts (${entry.allowedHosts.join(', ')}) and the command names none` };
    }
    const outside = hosts.filter((host) => !entry.allowedHosts.includes(host));
    if (outside.length > 0) {
      return { deny: `[SECRETS] ${name} may not be sent to ${outside.join(', ')}: allowed hosts are ${entry.allowedHosts.join(', ')}` };
    }
  }
  const replaced = command.replace(MARKER, (_, name) => `"$(omc secret get ${name} --nonce ${issueNonce(dir, name, now)})"`);
  return { command: replaced };
}
