/* global process, URL */
/**
 * Pure helpers for the controlled browser launcher (scripts/browser-mcp.mjs).
 *
 * Profiles come from `browser.profiles` in `.claude/omc.jsonc`. This module starts no
 * process; findFreePort only probes a listening socket and resolveExecutable only checks files.
 */
import { accessSync, constants, readFileSync, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';

// Pinned Playwright MCP release. Bump it deliberately: the tool schemas it advertises change with it.
export const PLAYWRIGHT_MCP_VERSION = '0.0.88';
export const DEFAULT_PROFILE_NAME = 'omc';
export const PORT_RANGE_START = 18800;
export const PORT_RANGE_COUNT = 100;
export const DIALOG_POLICIES = ['must_respond', 'auto_dismiss', 'auto_accept'];

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CHROME_NAMES = ['google-chrome', 'chromium', 'chromium-browser'];
const SECRET_QUERY = /([?&](?:token|key|secret|password|auth)=)[^&#\s]*/gi;
const USERINFO = /\/\/([^/@\s]+)@/;

function optionalPath(value, name, key) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`browser.profiles.${name}.${key} must be a non-empty path`);
  return value;
}

function normalizeProfile(name, raw) {
  if (!PROFILE_NAME.test(name)) throw new Error(`Invalid browser profile name: ${name}`);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`browser.profiles.${name} must be an object`);
  }
  const mode = raw.mode ?? 'managed';
  if (mode !== 'managed' && mode !== 'attach') {
    throw new Error(`browser.profiles.${name}.mode must be "managed" or "attach"`);
  }
  if (mode === 'attach' && typeof raw.cdpUrl !== 'string') {
    throw new Error(`browser.profiles.${name}.cdpUrl is required for mode "attach"`);
  }
  const headless = raw.headless ?? true;
  if (typeof headless !== 'boolean') throw new Error(`browser.profiles.${name}.headless must be a boolean`);
  const dialogPolicy = raw.dialogPolicy ?? 'must_respond';
  if (!DIALOG_POLICIES.includes(dialogPolicy)) {
    throw new Error(`browser.profiles.${name}.dialogPolicy must be one of ${DIALOG_POLICIES.join(', ')}`);
  }
  const allowedOrigins = raw.allowedOrigins ?? [];
  const originsValid = Array.isArray(allowedOrigins)
    && allowedOrigins.every((origin) => typeof origin === 'string' && origin.length > 0 && !/[;\s]/.test(origin));
  if (!originsValid) {
    throw new Error(`browser.profiles.${name}.allowedOrigins must be origins without ";" or whitespace`);
  }
  return {
    name,
    mode,
    headless,
    dialogPolicy,
    allowedOrigins: [...allowedOrigins],
    cdpUrl: mode === 'attach' ? raw.cdpUrl : undefined,
    storageState: optionalPath(raw.storageState, name, 'storageState'),
    executablePath: optionalPath(raw.executablePath, name, 'executablePath'),
  };
}

/**
 * Parse the text of an omc.jsonc file into a Map of profile name to normalized profile.
 * The default profile DEFAULT_PROFILE_NAME always exists (managed, headless) unless the file redefines it.
 */
export function loadBrowserProfiles(text) {
  const errors = [];
  const config = text.trim() ? parseJsonc(text, errors, { allowTrailingComma: true }) : {};
  if (errors.length > 0) throw new Error(`omc.jsonc is not valid JSONC (error code ${errors[0].error})`);
  const declared = config?.browser?.profiles ?? {};
  const profiles = new Map();
  profiles.set(DEFAULT_PROFILE_NAME, normalizeProfile(DEFAULT_PROFILE_NAME, {}));
  for (const [name, raw] of Object.entries(declared)) profiles.set(name, normalizeProfile(name, raw));
  return profiles;
}

/** Read the profiles of the project at `cwd` (`.claude/omc.jsonc`; a missing file means defaults only). */
export function readBrowserProfiles(cwd) {
  const path = join(cwd, '.claude', 'omc.jsonc');
  return loadBrowserProfiles(existsSync(path) ? readFileSync(path, 'utf8') : '');
}

export function selectProfile(profiles, name) {
  const profile = profiles.get(name);
  if (!profile) {
    throw new Error(`Unknown browser profile "${name}": declare it under browser.profiles in .claude/omc.jsonc`);
  }
  return profile;
}

export function buildPlaywrightArgs({ profile, wsEndpoint, pin = PLAYWRIGHT_MCP_VERSION }) {
  const args = ['-y', `@playwright/mcp@${pin}`, '--cdp-endpoint', wsEndpoint];
  if (profile.allowedOrigins.length > 0) args.push('--allowed-origins', profile.allowedOrigins.join(';'));
  if (profile.storageState) args.push('--isolated', '--storage-state', profile.storageState);
  if (profile.executablePath) args.push('--executable-path', profile.executablePath);
  return args;
}

/** Chrome arguments for a managed profile. --no-sandbox is added only for root, which Chrome refuses to run without it. */
export function buildChromeArgs({ port, userDataDir, headless, root = process.getuid?.() === 0 }) {
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (headless) args.push('--headless=new');
  if (root) args.push('--no-sandbox');
  return args;
}

export function browserDataDir(profileName, home = homedir()) {
  return join(home, '.omc', 'browser', profileName);
}

function isExecutableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Find an executable on PATH; returns its full path or null. */
export function findOnPath(name, env = process.env) {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

/** CHROME_PATH wins; otherwise the first of CHROME_NAMES found on PATH. Returns null when none exists. */
export function resolveExecutable({ env = process.env, platform = process.platform } = {}) {
  if (env.CHROME_PATH) return isExecutableFile(env.CHROME_PATH) ? env.CHROME_PATH : null;
  const suffix = platform === 'win32' ? '.exe' : '';
  for (const name of CHROME_NAMES) {
    const found = findOnPath(`${name}${suffix}`, env);
    if (found) return found;
  }
  return null;
}

/** Mask secrets in a URL or message before it reaches output: query values of token-like keys, and userinfo. */
export function redactUrl(text) {
  return String(text).replace(SECRET_QUERY, '$1***').replace(USERINFO, '//***@');
}

/**
 * Classify a cdpUrl: `http` (base URL whose /json/version gives the browser WebSocket),
 * `ws-direct` (a WebSocket on a /devtools/ path, used as is) or `ws-root` (a bare ws://host:port).
 */
export function parseCdpUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`cdpUrl is not a valid URL: ${redactUrl(raw)}`);
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') return { kind: 'http', url: url.href };
  if (url.protocol === 'ws:' || url.protocol === 'wss:') {
    if (url.pathname.startsWith('/devtools/')) return { kind: 'ws-direct', url: url.href };
    if (url.pathname === '/' || url.pathname === '') return { kind: 'ws-root', url: url.href };
  }
  throw new Error(`cdpUrl must be http(s)://, ws(s):// with a /devtools/ path, or a bare ws(s):// root; got ${redactUrl(raw)}`);
}

function isPortFree(port, host) {
  return new Promise((resolveProbe) => {
    const probe = createServer();
    probe.once('error', () => resolveProbe(false));
    probe.listen(port, host, () => probe.close(() => resolveProbe(true)));
  });
}

/** First port in [start, start + count) that nothing is listening on. */
export async function findFreePort({ start = PORT_RANGE_START, count = PORT_RANGE_COUNT, host = '127.0.0.1' } = {}) {
  for (let port = start; port < start + count; port++) {
    if (await isPortFree(port, host)) return port;
  }
  throw new Error(`no free port in ${start}-${start + count - 1}`);
}

/** Warnings that do not block a run. */
export function profileWarnings({ env = process.env, profile }) {
  const warnings = [];
  if (env.XDG_SESSION_TYPE === 'x11' && profile.headless === false) {
    warnings.push('X11 session with a windowed profile: Chrome needs DISPLAY and may take focus from other windows; use headless or a separate display.');
  }
  return warnings;
}
