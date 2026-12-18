/**
 * Sanitizer for a crash report text before it leaves the machine (`omc crash report`, the optional relay).
 *
 * Order: control characters, the Jev secret masks (maskSecrets), the user's private paths (OMC_JEV_COMPACT_PRIVATE_PATHS,
 * privatePathMask), then the rules of this module: e-mail addresses, IPv4 addresses, host names, the home directory and
 * absolute paths (a path under the plugin root stays relative to it). The last step is a residue scan: when an absolute
 * path or a secret-like token is still in the text, the result is a refusal with a reason, not the text.
 */

import { homedir, hostname } from 'node:os';
import { maskSecrets } from '../../scripts/lib/jev-mask.mjs';
import { privatePathMask } from '../../scripts/lib/jev-private-paths.mjs';

export const CRASH_RULES = ['email', 'ipv4', 'host', 'home', 'absolute-path'] as const;
export type CrashRule = (typeof CRASH_RULES)[number];

export interface SanitizeOptions {
  env?: NodeJS.ProcessEnv;
  /** Absolute plugin root; a path under it stays relative to it. */
  pluginRoot?: string;
  /** Rules to apply; the residue scan always runs. Defaults to every rule in CRASH_RULES. */
  rules?: readonly CrashRule[];
}

export type SanitizeResult = { refused: false; text: string } | { refused: true; reason: string };

const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const LOCAL_HOST = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|localdomain|lan|internal)\b/gi;
// A POSIX absolute path starts a token (after a space, a quote, an opening bracket or "="), and a Windows one is a drive.
const POSIX_PATH = /(^|[\s"'`(=])(\/[^\s"'`<>|;,()]+)/g;
const WINDOWS_PATH = /\b[A-Za-z]:\\[^\s"'`<>|;,()]*/g;
const SECRET_TOKEN = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,})/;
// A long run of letters and digits with both kinds, which is what a token looks like once the Jev rules have not masked it.
const MIXED_RUN = /\b(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{40,}\b/;

function trimSlash(path: string): string {
  return path.replace(/\/+$/, '');
}

function replacePath(path: string, pluginRoot: string | undefined): string {
  if (pluginRoot) {
    const root = trimSlash(pluginRoot);
    if (path === root) return '.';
    if (path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  }
  return '[path]';
}

function applyRules(text: string, options: SanitizeOptions, rules: readonly CrashRule[]): string {
  let out = text;
  if (rules.includes('email')) out = out.replace(EMAIL, '[email]');
  if (rules.includes('ipv4')) out = out.replace(IPV4, '[ip]');
  if (rules.includes('host')) {
    const own = hostname();
    if (own.length >= 3) out = out.split(own).join('[host]');
    out = out.replace(LOCAL_HOST, '[host]');
  }
  if (rules.includes('home')) {
    const home = trimSlash(homedir());
    if (home.length >= 2) out = out.replace(new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[/\\\s"'\`:),]|$)`, 'g'), '~');
  }
  if (rules.includes('absolute-path')) {
    out = out.replace(POSIX_PATH, (_match, before: string, path: string) => before + replacePath(path, options.pluginRoot));
    out = out.replace(WINDOWS_PATH, '[path]');
  }
  return out;
}

function residue(text: string): string | undefined {
  if (/(^|[\s"'`(=])\/[^\s"'`<>|;,()]+/.test(text) || /\b[A-Za-z]:\\/.test(text)) return 'an absolute path is still in the text';
  if (SECRET_TOKEN.test(text) || MIXED_RUN.test(text)) return 'a secret-like token is still in the text';
  return undefined;
}

export function sanitizeCrashText(input: string, options: SanitizeOptions = {}): SanitizeResult {
  const env = options.env ?? process.env;
  const rules = options.rules ?? CRASH_RULES;
  let text = input.replace(CONTROL, ' ');
  text = maskSecrets(text);
  const privateMask = privatePathMask(env);
  if (privateMask) text = privateMask(text);
  text = applyRules(text, options, rules);
  const reason = residue(text);
  if (reason) return { refused: true, reason };
  return { refused: false, text };
}
