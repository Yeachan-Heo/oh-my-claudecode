/* global process */
/**
 * Sanitizer for a crash report text before it leaves the machine (`omc crash report`, the optional relay).
 *
 * Order: control characters, the Jev secret masks (maskSecrets), the user's private paths (OMC_JEV_COMPACT_PRIVATE_PATHS,
 * privatePathMask), then the rules of this module: e-mail addresses, IP addresses (IPv4 and IPv6), URLs and host names,
 * the home directory and absolute paths (POSIX and Windows, UNC shares too). The last step is a residue scan: when an
 * absolute path or a secret-like token is still in the text, the result is a refusal with a reason, not the text.
 */

import { homedir, hostname } from 'node:os';
import { maskSecrets } from './jev-mask.mjs';
import { privatePathMask } from './jev-private-paths.mjs';

export const CRASH_RULES = Object.freeze(['email', 'ipv4', 'host', 'home', 'absolute-path']);

// eslint-disable-next-line no-control-regex -- the control characters are what this rule removes
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// IPv6 in its full and compressed forms. Anchored on both sides, so a time such as 10:20:30 or a C++ name std::string is not one.
const IPV6 =
  /(?<![0-9A-Za-z:])(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,7}:|(?:[0-9a-f]{1,4}:){1,6}:[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,5}(?::[0-9a-f]{1,4}){1,2}|(?:[0-9a-f]{1,4}:){1,4}(?::[0-9a-f]{1,4}){1,3}|(?:[0-9a-f]{1,4}:){1,3}(?::[0-9a-f]{1,4}){1,4}|(?:[0-9a-f]{1,4}:){1,2}(?::[0-9a-f]{1,4}){1,5}|[0-9a-f]{1,4}:(?::[0-9a-f]{1,4}){1,6}|:(?::[0-9a-f]{1,4}){1,7})(?![0-9A-Za-z:])/gi;
// A URL with its scheme: the whole text after "scheme://" goes, the host and the path with it.
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]*/gi;
const LOCAL_HOST = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|localdomain|lan|internal)\b/gi;
// A host name written after a resolver or connection error (ENOTFOUND git.corp.example, ECONNREFUSED db.corp.example:5432).
// Only these forms are removed: a bare name anywhere else is not known to be a host.
const HOST_AFTER_ERROR = /((?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)\s+)[A-Za-z0-9.-]+/g;
// The scheme of a file URL (an ESM stack frame prints one): removed first, so its path is a POSIX path or a drive path.
const FILE_URL = /file:\/\/(?:localhost)?/gi;
// A POSIX absolute path starts where a relative path cannot continue: at the start of the text, after a character that is
// not a word, dot, tilde, slash, backslash or hyphen (a space, a quote, a bracket, "=", ":", ",", "@", ">", "|", ";", "&"),
// after a short option such as -I or -L, or after the escape \n, \r or \t of JSON-escaped output. A "/" inside src/index.ts does not start one.
// A Windows path starts with a drive, and a UNC share with two backslashes.
const POSIX_PATH = /(?:^|(?<![A-Za-z0-9_.~/\\-])|(?<=(?:^|[^A-Za-z0-9_.~/\\-])-[A-Za-z])|(?<=\\[nrt]))\/[^\s"'`<>|;,()]+/g;
// A tilde path that a user or a shell wrote (~/clients/x, ~\clients\x): the same form of the home directory, so it is replaced the same way.
const TILDE_PATH = /~[/\\][^\s"'`<>|;,()]*/g;
const UNC_PATH = /\\\\[^\s"'`<>|;,()]+/g;
// A drive path is written with a backslash or with a slash (C:/Users).
const WINDOWS_PATH = /\b[A-Za-z]:[\\/][^\s"'`<>|;,()]*/g;
// The residue scan is stricter than the replacement: a "/" followed by a name is a path unless a word, dot or tilde precedes it.
const RESIDUE_POSIX_PATH = /(?<![A-Za-z0-9_.~])\/[A-Za-z0-9_.-]/;
const RESIDUE_TILDE_PATH = /~[/\\]\S/;
const RESIDUE_WINDOWS_PATH = /\b[A-Za-z]:[\\/]/;
const RESIDUE_UNC_PATH = /\\\\[^\s"'`<>|;,()]/;
const SECRET_TOKEN = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,})/;
// A long run of letters and digits with both kinds: what a token looks like once the Jev rules have not masked it.
const MIXED_RUN = /\b(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{40,}\b/;

function trimSlash(path) {
  return path.replace(/\/+$/, '');
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyRules(text, { rules }) {
  let out = text.replace(FILE_URL, '');
  if (rules.includes('host')) out = out.replace(URL_TEXT, '[url]');
  if (rules.includes('email')) out = out.replace(EMAIL, '[email]');
  // The "ipv4" rule covers IPv6 too.
  if (rules.includes('ipv4')) out = out.replace(IPV4, '[ip]').replace(IPV6, '[ip]');
  if (rules.includes('host')) {
    const own = hostname();
    if (own.length >= 3) out = out.split(own).join('[host]');
    out = out.replace(LOCAL_HOST, '[host]');
    out = out.replace(HOST_AFTER_ERROR, '$1[host]');
  }
  if (rules.includes('home')) {
    // The home directory with backslashes and with slashes (C:\Users\jan and C:/Users/jan). A path under it is a path, not a
    // tilde: the tail goes with the directory, so a project directory name does not survive as ~/name.
    const home = trimSlash(homedir());
    const forms = [...new Set([home, home.replace(/\\/g, '/')])];
    if (home.length >= 2) {
      out = out.replace(
        new RegExp(`(?:${forms.map(escapeRegExp).join('|')})(?![A-Za-z0-9_.-])(?:[/\\\\][^\\s"'\`<>|;,()]*)?`, 'g'),
        (match) => (match.length > home.length ? '[path]' : '~'),
      );
    }
    out = out.replace(TILDE_PATH, '[path]');
  }
  if (rules.includes('absolute-path')) {
    out = out.replace(POSIX_PATH, '[path]');
    out = out.replace(UNC_PATH, '[path]');
    out = out.replace(WINDOWS_PATH, '[path]');
  }
  return out;
}

function residue(text) {
  if (RESIDUE_POSIX_PATH.test(text) || RESIDUE_TILDE_PATH.test(text) || RESIDUE_WINDOWS_PATH.test(text) || RESIDUE_UNC_PATH.test(text)) {
    return 'an absolute path is still in the text';
  }
  if (SECRET_TOKEN.test(text) || MIXED_RUN.test(text)) return 'a secret-like token is still in the text';
  return undefined;
}

/**
 * Returns { refused: false, text } or { refused: true, reason }.
 * options: env (default process.env), rules (default CRASH_RULES; the residue scan always runs).
 */
export function sanitizeCrashText(input, options = {}) {
  const env = options.env ?? process.env;
  const rules = options.rules ?? CRASH_RULES;
  let text = String(input).replace(CONTROL, ' ');
  text = maskSecrets(text);
  const privateMask = privatePathMask(env);
  if (privateMask) text = privateMask(text);
  text = applyRules(text, { rules });
  const reason = residue(text);
  if (reason) return { refused: true, reason };
  return { refused: false, text };
}
