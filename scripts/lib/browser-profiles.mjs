/* global process, URL */
/**
 * Pure helpers for the controlled browser launcher (scripts/browser-mcp.mjs).
 *
 * Profiles come from `browser.profiles` in two files: the user config (claude-omc/config.jsonc under the user config
 * directory), which is trusted, and the project file `.claude/omc.jsonc`, which a cloned repository controls and which may
 * only add managed profiles. This module starts no process; findFreePort only probes a listening socket and
 * resolveExecutable only checks files.
 */
import { accessSync, constants, readFileSync, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { stripJsoncComments } from './agent-model-config.mjs';

// Pinned Playwright MCP release. Bump it deliberately: the tool schemas it advertises change with it.
export const PLAYWRIGHT_MCP_VERSION = '0.0.88';
export const DEFAULT_PROFILE_NAME = 'omc';
export const PORT_RANGE_START = 18800;
export const PORT_RANGE_COUNT = 100;
export const DIALOG_POLICIES = ['must_respond', 'auto_dismiss', 'auto_accept'];

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CHROME_NAMES = ['google-chrome', 'chromium', 'chromium-browser'];
// Windows installs chrome.exe, which is not on PATH by default; it is also searched in the Program Files directories.
const WINDOWS_CHROME_NAMES = [...CHROME_NAMES, 'chrome'];
const WINDOWS_INSTALL_DIRS = ['ProgramFiles', 'ProgramFiles(x86)'];
// macOS installs Chrome and Chromium as application bundles, which are never on PATH.
const MAC_CHROME_APPS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];
// A query key that names a secret: token, key, secret, password, auth, signature, credential, in any casing and with any
// prefix or suffix (apiKey, api_key, access_token, X-Amz-Signature).
const SECRET_QUERY = /([?&][^=&#\s]*(?:token|key|secret|pass(?:word)?|auth|sig(?:nature)?|credential)[^=&#\s]*=)[^&#\s]*/gi;
const USERINFO = /(\/\/)([^/?#\s]*@)/g;

const USER_CONFIG = 'claude-omc/config.jsonc';

function optionalPath(value, name, key) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`browser.profiles.${name}.${key} must be a non-empty path`);
  return value;
}

/**
 * `source` is `user` or `project`. A project profile may not attach to a browser, pass a cdpUrl, auto-accept dialogs, or name
 * a storageState or an executablePath: those reach the user's own logged-in browser, skip the page's prompts or start a
 * program, and a cloned repository must not decide that.
 */
function normalizeProfile(name, raw, source) {
  if (!PROFILE_NAME.test(name)) throw new Error(`Invalid browser profile name: ${name}`);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`browser.profiles.${name} must be an object`);
  }
  const mode = raw.mode ?? 'managed';
  if (mode !== 'managed' && mode !== 'attach') {
    throw new Error(`browser.profiles.${name}.mode must be "managed" or "attach"`);
  }
  if (source === 'project' && mode === 'attach') {
    throw new Error(`browser.profiles.${name}.mode "attach" is allowed only in the user config (${USER_CONFIG}), not in the project file`);
  }
  if (source === 'project' && raw.cdpUrl !== undefined) {
    throw new Error(`browser.profiles.${name}.cdpUrl is allowed only in the user config (${USER_CONFIG}), not in the project file`);
  }
  for (const key of ['storageState', 'executablePath']) {
    if (source === 'project' && raw[key] !== undefined) {
      throw new Error(`browser.profiles.${name}.${key} is allowed only in the user config (${USER_CONFIG}), not in the project file`);
    }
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
  if (source === 'project' && dialogPolicy === 'auto_accept') {
    throw new Error(`browser.profiles.${name}.dialogPolicy "auto_accept" is allowed only in the user config (${USER_CONFIG}), not in the project file`);
  }
  // An attached browser is the user's own: the guard answers the dialogs of every tab in it, so no tab's prompt is accepted blind.
  if (mode === 'attach' && dialogPolicy === 'auto_accept') {
    throw new Error(`browser.profiles.${name}.dialogPolicy "auto_accept" is not allowed for mode "attach": the guard answers every tab of the attached browser`);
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
 * Parse the text of a config file into a Map of the profiles it declares. `source` is `user` or `project`, see
 * normalizeProfile. The text is read with stripJsoncComments from agent-model-config.mjs (comments and trailing commas), so
 * the launcher needs no npm package to read a profile. A config that does not mention browser is not read at all.
 */
export async function loadBrowserProfiles(text, source = 'user') {
  const profiles = new Map();
  if (!/\bbrowser\b/.test(text)) return profiles;
  let config;
  try {
    config = JSON.parse(stripJsoncComments(text));
  } catch (error) {
    throw new Error(`browser config is not valid JSONC: ${error.message}`);
  }
  for (const [name, raw] of Object.entries(config?.browser?.profiles ?? {})) {
    profiles.set(name, normalizeProfile(name, raw, source));
  }
  return profiles;
}

/** The user config directory, the one src/utils/paths.ts getConfigDir returns. */
export function userConfigDir(env = process.env, platform = process.platform) {
  if (platform === 'win32') return env.APPDATA || join(homedir(), 'AppData', 'Roaming');
  return env.XDG_CONFIG_HOME || join(homedir(), '.config');
}

function readConfigText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

/**
 * The profiles visible in the project at `cwd`. The default profile DEFAULT_PROFILE_NAME always exists (managed,
 * headless) unless a config redefines it. A profile of the user config replaces one of the project with the same name.
 */
export async function readBrowserProfiles(cwd, env = process.env) {
  const profiles = new Map([[DEFAULT_PROFILE_NAME, normalizeProfile(DEFAULT_PROFILE_NAME, {}, 'user')]]);
  const project = await loadBrowserProfiles(readConfigText(join(cwd, '.claude', 'omc.jsonc')), 'project');
  const user = await loadBrowserProfiles(readConfigText(join(userConfigDir(env), USER_CONFIG)), 'user');
  for (const [name, profile] of project) profiles.set(name, profile);
  for (const [name, profile] of user) profiles.set(name, profile);
  return profiles;
}

export function selectProfile(profiles, name) {
  const profile = profiles.get(name);
  if (!profile) {
    throw new Error(`Unknown browser profile "${name}": declare it under browser.profiles in .claude/omc.jsonc`);
  }
  return profile;
}

/**
 * How to start npx: `{ command, prefix }`, where the arguments go after `prefix`, or null when npx cannot be found. On POSIX
 * that is `npx` on PATH. On Windows npx is npx.cmd, which Node 20.12+ refuses to spawn without a shell, and a shell would
 * let the arguments (allowedOrigins, a cdpUrl) inject commands. So there npm's npx-cli.js runs under the node that runs
 * the launcher; a standard Node install keeps node.exe next to npm.
 */
export function resolveNpx({
  env = process.env,
  platform = process.platform,
  execPath = process.execPath,
  exists = existsSync,
} = {}) {
  if (platform !== 'win32') {
    const npx = findOnPath('npx', env);
    return npx === null ? null : { command: npx, prefix: [] };
  }
  const cli = join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return exists(cli) ? { command: execPath, prefix: [cli] } : null;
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

/** Chrome user-data directory of a profile. It sits under the user's home, not the repository, so every repository shares it. */
export function browserDataDir(profileName) {
  return join(homedir(), '.omc', 'browser', profileName);
}

/**
 * State of the managed Chrome of every profile: the state file, the lock and the leases. It sits beside the profile data,
 * not under a repository, because every repository shares that Chrome and must see the same state. Profile names cannot
 * start with a dot, so `.state` never collides with a data directory.
 */
export function browserStateDir() {
  return join(homedir(), '.omc', 'browser', '.state');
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

/**
 * CHROME_PATH wins, and a CHROME_PATH that is not an executable file gives null. Otherwise the first Chrome name found on
 * PATH; on macOS the Chrome and Chromium applications; on Windows also the Chrome install under a Program Files directory.
 * Returns null when none exists. `isExecutable` is injectable for tests.
 */
export function resolveExecutable({ env = process.env, platform = process.platform, isExecutable = isExecutableFile } = {}) {
  if (env.CHROME_PATH) return isExecutable(env.CHROME_PATH) ? env.CHROME_PATH : null;
  const windows = platform === 'win32';
  const suffix = windows ? '.exe' : '';
  for (const name of windows ? WINDOWS_CHROME_NAMES : CHROME_NAMES) {
    const found = findOnPath(`${name}${suffix}`, env);
    if (found) return found;
  }
  if (platform === 'darwin') {
    for (const app of MAC_CHROME_APPS) {
      if (isExecutable(app)) return app;
    }
  }
  if (windows) {
    for (const key of WINDOWS_INSTALL_DIRS) {
      if (!env[key]) continue;
      const installed = join(env[key], 'Google', 'Chrome', 'Application', 'chrome.exe');
      if (isExecutable(installed)) return installed;
    }
  }
  return null;
}

/** Mask secrets in a URL or message before it reaches output: query values of token-like keys, and userinfo. */
export function redactUrl(text) {
  return String(text).replace(SECRET_QUERY, '$1***').replace(USERINFO, '$1***@');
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
  if (url.username !== '' || url.password !== '') {
    throw new Error(
      `cdpUrl with userinfo is not supported: the CDP WebSocket connections cannot send Basic authentication (${redactUrl(raw)})`,
    );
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

/**
 * First port in [start, start + count) that nothing is listening on and that `exclude` (a Set of ports recorded by other
 * profiles) does not name.
 */
export async function findFreePort({
  start = PORT_RANGE_START,
  count = PORT_RANGE_COUNT,
  host = '127.0.0.1',
  exclude = new Set(),
} = {}) {
  for (let port = start; port < start + count; port++) {
    if (!exclude.has(port) && (await isPortFree(port, host))) return port;
  }
  throw new Error(`no free port in ${start}-${start + count - 1}`);
}

/**
 * The browser binary a managed profile starts: its executablePath when it names one (null when that is not an executable
 * file), otherwise the one resolveExecutable finds.
 */
export function profileExecutable(profile, env = process.env) {
  if (profile.executablePath === undefined) return resolveExecutable({ env });
  return isExecutableFile(profile.executablePath) ? profile.executablePath : null;
}

/** Warnings that do not block a run. */
export function profileWarnings({ env = process.env, profile }) {
  const warnings = [];
  if (env.XDG_SESSION_TYPE === 'x11' && profile.headless === false) {
    warnings.push('X11 session with a windowed profile: Chrome needs DISPLAY and may take focus from other windows; use headless or a separate display.');
  }
  return warnings;
}
