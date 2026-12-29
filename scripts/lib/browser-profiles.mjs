/* global process, URL */
/**
 * Pure helpers for the controlled browser launcher (scripts/browser-mcp.mjs).
 *
 * Profiles come from `browser.profiles` in two files: the user config (claude-omc/config.jsonc under the user config
 * directory), which is trusted, and the project file `.claude/omc.jsonc`, which a cloned repository controls and which may
 * only add managed profiles. This module starts no process; findFreePort only probes a listening socket and
 * resolveNpx only looks up files.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { stripJsoncComments } from './agent-model-config.mjs';
import { findOnPath } from './browser-detect.mjs';

// Moved to browser-detect.mjs, which the launcher and the feature panel import; re-exported for the other importers.
export { findPlaywrightFirefox, profileExecutable } from './browser-detect.mjs';

// Pinned Playwright MCP release. Bump it deliberately: the tool schemas it advertises change with it.
export const PLAYWRIGHT_MCP_VERSION = '0.0.88';
// Pinned releases of the browser makers' own MCP servers: the native driver. Bump them deliberately, as above.
export const CHROME_DEVTOOLS_MCP_VERSION = '1.17.0';
export const FIREFOX_MCP_VERSION = '0.11.2';
export const DEFAULT_PROFILE_NAME = 'omc';
export const PORT_RANGE_START = 18800;
export const PORT_RANGE_COUNT = 100;
export const DIALOG_POLICIES = ['must_respond', 'auto_dismiss', 'auto_accept'];

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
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
  const browser = raw.browser ?? 'chrome';
  if (browser !== 'chrome' && browser !== 'firefox') {
    throw new Error(`browser.profiles.${name}.browser must be "chrome" or "firefox"`);
  }
  if (browser === 'firefox' && mode === 'attach') {
    throw new Error(`browser.profiles.${name}.browser "firefox" is not allowed with mode "attach": Firefox is started by its MCP server and cannot attach to a running browser`);
  }
  // allowedOrigins and storageState are Playwright MCP options, so a profile that sets either runs on Playwright unless it says otherwise.
  const playwrightOnly = (Array.isArray(raw.allowedOrigins) && raw.allowedOrigins.length > 0) || raw.storageState !== undefined;
  const driver = raw.driver ?? (playwrightOnly ? 'playwright' : 'native');
  if (driver !== 'native' && driver !== 'playwright') {
    throw new Error(`browser.profiles.${name}.driver must be "native" or "playwright"`);
  }
  if (driver === 'native') {
    if (Array.isArray(raw.allowedOrigins) && raw.allowedOrigins.length > 0) {
      throw new Error(`browser.profiles.${name}.allowedOrigins requires driver "playwright"`);
    }
    if (raw.storageState !== undefined) throw new Error(`browser.profiles.${name}.storageState requires driver "playwright"`);
  }
  if (browser === 'firefox' && driver === 'playwright' && raw.executablePath !== undefined) {
    throw new Error(`browser.profiles.${name}.executablePath is not allowed with browser "firefox" and driver "playwright": Playwright MCP runs its own Firefox build`);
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
  if (browser === 'firefox' && dialogPolicy !== 'must_respond') {
    throw new Error(`browser.profiles.${name}.dialogPolicy "${dialogPolicy}" is not allowed with browser "firefox": the dialog guard needs a DevTools endpoint`);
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
    browser,
    driver,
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
export function loadBrowserProfilesSync(text, source = 'user') {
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

export async function loadBrowserProfiles(text, source = 'user') {
  return loadBrowserProfilesSync(text, source);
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
export function readBrowserProfilesSync(cwd, env = process.env) {
  const profiles = new Map([[DEFAULT_PROFILE_NAME, normalizeProfile(DEFAULT_PROFILE_NAME, {}, 'user')]]);
  const project = loadBrowserProfilesSync(readConfigText(join(cwd, '.claude', 'omc.jsonc')), 'project');
  const user = loadBrowserProfilesSync(readConfigText(join(userConfigDir(env), USER_CONFIG)), 'user');
  for (const [name, profile] of project) profiles.set(name, profile);
  for (const [name, profile] of user) profiles.set(name, profile);
  return profiles;
}

export async function readBrowserProfiles(cwd, env = process.env) {
  return readBrowserProfilesSync(cwd, env);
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
  const firefox = profile.browser === 'firefox';
  const args = ['-y', `@playwright/mcp@${pin}`];
  // Firefox has no DevTools endpoint: Playwright MCP starts its own Firefox, in memory.
  if (firefox) args.push('--browser', 'firefox', '--isolated');
  else args.push('--cdp-endpoint', wsEndpoint);
  if (firefox && profile.headless) args.push('--headless');
  if (profile.allowedOrigins.length > 0) args.push('--allowed-origins', profile.allowedOrigins.join(';'));
  if (profile.storageState) {
    if (!firefox) args.push('--isolated');
    args.push('--storage-state', profile.storageState);
  }
  if (profile.executablePath) args.push('--executable-path', profile.executablePath);
  return args;
}

/**
 * The MCP server argv of a profile. The playwright driver gets buildPlaywrightArgs. The native driver gets the browser maker's
 * server: chrome-devtools-mcp attaches to the DevTools endpoint of the managed Chrome, and @mozilla/firefox-mcp starts Firefox on
 * `dataDir` (the profile's own data dir unless a session copy is given). `firefoxPath` is the Firefox the launcher found for it.
 */
export function buildMcpArgs({ profile, wsEndpoint, dataDir = browserDataDir(profile.name), firefoxPath = null }) {
  if (profile.driver === 'playwright') return buildPlaywrightArgs({ profile, wsEndpoint });
  if (profile.browser === 'firefox') {
    const args = ['-y', `@mozilla/firefox-mcp@${FIREFOX_MCP_VERSION}`, '--profile-path', dataDir];
    if (profile.headless) args.push('--headless');
    if (firefoxPath !== null) args.push('--firefox-path', firefoxPath);
    return args;
  }
  return [
    '-y',
    `chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}`,
    '--wsEndpoint',
    wsEndpoint,
    '--no-usage-statistics',
    '--no-performance-crux',
  ];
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

/**
 * Directories of a personal browser profile of Chrome (stable, Beta, Dev, Canary, unstable), Chromium, Edge, Brave and Opera. A
 * managed profile must not use one of them, nor lie inside one. Linux roots are ~/.config and XDG_CONFIG_HOME; CHROME_CONFIG_HOME
 * is taken whole; Windows folders sit under LOCALAPPDATA and APPDATA, or home/AppData/Local and home/AppData/Roaming when those are unset.
 */
export function personalBrowserDirs({ home = homedir(), env = process.env } = {}) {
  const linuxNames = [
    'google-chrome',
    'google-chrome-beta',
    'google-chrome-unstable',
    'chromium',
    'BraveSoftware',
    'microsoft-edge',
    'microsoft-edge-beta',
    'microsoft-edge-dev',
    'opera',
    'opera-beta',
    'opera-developer',
  ];
  const dirs = [];
  for (const root of [join(home, '.config'), env.XDG_CONFIG_HOME]) {
    if (root) for (const name of linuxNames) dirs.push(join(root, name));
  }
  if (env.CHROME_CONFIG_HOME) dirs.push(env.CHROME_CONFIG_HOME);
  dirs.push(
    join(home, 'snap', 'chromium', 'common', 'chromium'),
    join(home, 'snap', 'brave', 'current', '.config', 'BraveSoftware'),
    join(home, '.var', 'app', 'org.chromium.Chromium', 'config', 'chromium'),
    join(home, '.var', 'app', 'com.google.Chrome', 'config', 'google-chrome'),
    join(home, '.var', 'app', 'com.brave.Browser', 'config', 'BraveSoftware'),
    join(home, '.var', 'app', 'com.microsoft.Edge', 'config', 'microsoft-edge'),
    join(home, 'snap', 'opera', 'current', '.config', 'opera'),
    join(home, '.var', 'app', 'com.opera.Opera', 'config', 'opera'),
  );
  const appSupport = join(home, 'Library', 'Application Support');
  dirs.push(
    join(appSupport, 'Google', 'Chrome'),
    join(appSupport, 'Google', 'Chrome Beta'),
    join(appSupport, 'Google', 'Chrome Dev'),
    join(appSupport, 'Google', 'Chrome Canary'),
    join(appSupport, 'Chromium'),
    join(appSupport, 'BraveSoftware'),
    join(appSupport, 'Microsoft Edge'),
    join(appSupport, 'Microsoft Edge Beta'),
    join(appSupport, 'Microsoft Edge Dev'),
    join(appSupport, 'com.operasoftware.Opera'),
    join(appSupport, 'com.operasoftware.OperaNext'),
    join(appSupport, 'com.operasoftware.OperaDeveloper'),
    join(appSupport, 'com.operasoftware.OperaGX'),
  );
  const localAppData = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
  dirs.push(
    win32.join(localAppData, 'Google', 'Chrome', 'User Data'),
    win32.join(localAppData, 'Google', 'Chrome Beta', 'User Data'),
    win32.join(localAppData, 'Google', 'Chrome Dev', 'User Data'),
    win32.join(localAppData, 'Google', 'Chrome SxS', 'User Data'),
    win32.join(localAppData, 'Chromium', 'User Data'),
    win32.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
    win32.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
    win32.join(localAppData, 'Microsoft', 'Edge Beta', 'User Data'),
    win32.join(localAppData, 'Microsoft', 'Edge Dev', 'User Data'),
    win32.join(localAppData, 'Opera Software'),
  );
  const roamingAppData = env.APPDATA || win32.join(home, 'AppData', 'Roaming');
  dirs.push(win32.join(roamingAppData, 'Opera Software'));
  return dirs;
}

function entryExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function readLinkOrNull(path) {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/**
 * The longest existing prefix of an absolute path with its symlinks resolved, plus the missing rest. A dangling symlink is
 * followed to its target, so a link to a directory that does not exist yet still points where the launcher would write.
 */
function realPathOf(path, pathMod, hops = 0) {
  let existing = path;
  const rest = [];
  while (!entryExists(existing)) {
    const parent = pathMod.dirname(existing);
    if (parent === existing) break;
    rest.unshift(pathMod.basename(existing));
    existing = parent;
  }
  try {
    return pathMod.join(realpathSync(existing), ...rest);
  } catch {
    // Not resolvable on this host (a Windows path on another host, or a dangling link).
    const link = readLinkOrNull(existing);
    if (link !== null && hops < 40) {
      // A relative link is relative to the directory the kernel reaches, so that directory is resolved first.
      const parent = realPathOf(pathMod.dirname(existing), pathMod, hops + 1);
      return realPathOf(pathMod.resolve(parent, link, ...rest), pathMod, hops + 1);
    }
    return pathMod.join(existing, ...rest);
  }
}

/**
 * Throw when the profile's data dir (~/.omc/browser/<name>, after symlinks are resolved) is a personal browser profile,
 * lies inside one, or contains one. Case is folded on macOS and Windows. Returns the profile unchanged otherwise.
 */
export function refusePersonalProfile(
  profile,
  { home = homedir(), platform = process.platform, env = process.env, dataDir = browserDataDir(profile.name) } = {},
) {
  const pathMod = platform === 'win32' ? win32 : posix;
  const fold = platform === 'darwin' || platform === 'win32' ? (path) => path.toLowerCase() : (path) => path;
  const withSep = (path) => (path.endsWith(pathMod.sep) ? path : path + pathMod.sep);
  const target = fold(realPathOf(pathMod.resolve(dataDir), pathMod));
  for (const dir of personalBrowserDirs({ home, env })) {
    const personal = fold(realPathOf(pathMod.resolve(dir), pathMod));
    if (target === personal || target.startsWith(withSep(personal)) || personal.startsWith(withSep(target))) {
      throw new Error(`refusing personal browser profile: ${dataDir} overlaps ${dir}`);
    }
  }
  return profile;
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

/** Warnings that do not block a run. */
export function profileWarnings({ env = process.env, profile }) {
  const warnings = [];
  if (env.XDG_SESSION_TYPE === 'x11' && profile.headless === false) {
    const browser = profile.browser === 'firefox' ? 'Firefox' : 'Chrome';
    warnings.push(`X11 session with a windowed profile: ${browser} needs DISPLAY and may take focus from other windows; use headless or a separate display.`);
  }
  return warnings;
}
