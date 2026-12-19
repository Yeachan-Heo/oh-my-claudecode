/* global process */
/**
 * Sanitizer for a crash report text before it leaves the machine (`omc crash report`, the optional relay).
 *
 * Order: control characters, the Jev secret masks (maskSecrets), the user's private paths (OMC_JEV_COMPACT_PRIVATE_PATHS,
 * privatePathMask), then the rules of this module: e-mail addresses, IPv4 addresses, host names, the home directory and
 * absolute paths (a path under the plugin root stays relative to it). The last step is a residue scan: when an absolute
 * path or a secret-like token is still in the text, the result is a refusal with a reason, not the text.
 */

import { homedir, hostname } from 'node:os';
import { maskSecrets } from './jev-mask.mjs';
import { privatePathMask } from './jev-private-paths.mjs';

export const CRASH_RULES = Object.freeze(['email', 'ipv4', 'host', 'home', 'absolute-path']);

// eslint-disable-next-line no-control-regex -- the control characters are what this rule removes
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const LOCAL_HOST = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|localdomain|lan|internal)\b/gi;
// The scheme of a file URL (an ESM stack frame prints one): removed first, so its path is a POSIX path or a drive path.
const FILE_URL = /file:\/\/(?:localhost)?/gi;
// A POSIX absolute path starts a token (after a space, a quote, an opening bracket or "="); a Windows one starts with a drive.
const POSIX_PATH = /(^|[\s"'`(=])(\/[^\s"'`<>|;,()]+)/g;
// A drive path is written with a backslash or with a slash (C:/Users).
const WINDOWS_PATH = /\b[A-Za-z]:[\\/][^\s"'`<>|;,()]*/g;
const RESIDUE_POSIX_PATH = /(^|[\s"'`(=])\/[^\s"'`<>|;,()]+/;
const RESIDUE_WINDOWS_PATH = /\b[A-Za-z]:[\\/]/;
const SECRET_TOKEN = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,})/;
// A long run of letters and digits with both kinds: what a token looks like once the Jev rules have not masked it.
const MIXED_RUN = /\b(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{40,}\b/;

function trimSlash(path) {
  return path.replace(/\/+$/, '');
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replacePath(path, pluginRoot) {
  if (pluginRoot) {
    const root = trimSlash(pluginRoot);
    if (path === root) return '.';
    if (path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  }
  return '[path]';
}

function applyRules(text, { pluginRoot, rules }) {
  let out = text.replace(FILE_URL, '');
  if (rules.includes('email')) out = out.replace(EMAIL, '[email]');
  if (rules.includes('ipv4')) out = out.replace(IPV4, '[ip]');
  if (rules.includes('host')) {
    const own = hostname();
    if (own.length >= 3) out = out.split(own).join('[host]');
    out = out.replace(LOCAL_HOST, '[host]');
  }
  if (rules.includes('home')) {
    // The home directory with backslashes and with slashes (C:\Users\jan and C:/Users/jan).
    const home = trimSlash(homedir());
    const forms = [...new Set([home, home.replace(/\\/g, '/')])];
    if (home.length >= 2) out = out.replace(new RegExp(`(?:${forms.map(escapeRegExp).join('|')})(?=[/\\\\\\s"'\`:),]|$)`, 'g'), '~');
  }
  if (rules.includes('absolute-path')) {
    out = out.replace(POSIX_PATH, (_match, before, path) => before + replacePath(path, pluginRoot));
    out = out.replace(WINDOWS_PATH, '[path]');
  }
  return out;
}

function residue(text) {
  if (RESIDUE_POSIX_PATH.test(text) || RESIDUE_WINDOWS_PATH.test(text)) return 'an absolute path is still in the text';
  if (SECRET_TOKEN.test(text) || MIXED_RUN.test(text)) return 'a secret-like token is still in the text';
  return undefined;
}

/**
 * Returns { refused: false, text } or { refused: true, reason }.
 * options: env (default process.env), pluginRoot (an absolute path under it stays relative), rules (default CRASH_RULES;
 * the residue scan always runs).
 */
export function sanitizeCrashText(input, options = {}) {
  const env = options.env ?? process.env;
  const rules = options.rules ?? CRASH_RULES;
  let text = String(input).replace(CONTROL, ' ');
  text = maskSecrets(text);
  const privateMask = privatePathMask(env);
  if (privateMask) text = privateMask(text);
  text = applyRules(text, { pluginRoot: options.pluginRoot, rules });
  const reason = residue(text);
  if (reason) return { refused: true, reason };
  return { refused: false, text };
}
