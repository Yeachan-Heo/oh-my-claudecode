#!/usr/bin/env node
/* global process, console, Buffer, URL */
/**
 * Export the cookies of one domain from a dedicated automation browser profile into a Playwright
 * storage state file. The controlled browser (scripts/browser-mcp.mjs) reads that file through the
 * profile field `storageState`.
 *
 *   node scripts/cookie-export.mjs --browser <firefox|chromium> --profile <dir> --domain <domain>
 *
 * Opt-in: OMC_COOKIE_EXPORT=1. The output holds a live session, so it is written with mode 0600 to
 * ${XDG_STATE_HOME:-~/.local/state}/omc/cookies/<domain>.json. A relative XDG_STATE_HOME is ignored, and the file is
 * refused inside the git worktree of the working directory, after resolving links. The file is renamed into place, so a
 * link at its path is replaced and not written through.
 * A profile inside the user's own browser data directory is refused: attach to that browser over CDP.
 *
 * Firefox expiry is in milliseconds from database schema 16 on and is written in seconds. Firefox session cookies are
 * not stored in cookies.sqlite, so they are not exported. A partitioned cookie is exported only when its top-level site is
 * the domain or a parent of it; a partitioned copy is dropped when a live unpartitioned cookie has the same name, host and
 * path, and an expired unpartitioned cookie is dropped when a live partitioned copy has the same key.
 *
 * Chromium values are read on Linux only. Their encryption is decrypted with the v10 key (fixed) or
 * the v11 key (keyring, under application chrome or chromium, whichever decrypts); from cookie database schema version 24
 * the plaintext starts with the SHA-256 of the host key, which is checked and removed. A value that does not decrypt to printable ASCII is refused, not guessed.
 * The live-profile guard covers the common locations of Firefox on Linux, macOS and Windows, and of the Chromium family
 * on Linux (beta, dev, nightly, snap and Flatpak builds included; the list is in liveRoots), after resolving links; a profile
 * elsewhere is not checked. Under WSL the Firefox profiles of each Windows user, /mnt/<drive>/Users/<user>/AppData/Roaming/Mozilla/Firefox,
 * are checked too; when /mnt cannot be listed the export is refused (live_profile_unknown). Windows Chromium profiles under /mnt are not checked.
 * Firefox also keeps its profiles under $XDG_CONFIG_HOME/mozilla/firefox from version 147.
 * Exit codes: 0 written, 2 usage error, 3 refused, 1 other failure.
 */
import { spawnSync } from 'node:child_process';
import { createDecipheriv, createHash, pbkdf2Sync, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const loadRequire = createRequire(import.meta.url);
const SAME_SITE = ['None', 'Lax', 'Strict'];
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const WEBKIT_EPOCH_OFFSET_SECONDS = 11644473600;
const CHROMIUM_SALT = 'saltysalt';
const CHROMIUM_IV = Buffer.alloc(16, 0x20);
const CHROMIUM_V10_PASSWORD = 'peanuts';
const CHROMIUM_HASHED_SCHEMA = 24;
// From schema 16 Firefox keeps moz_cookies.expiry in milliseconds (migration 15 multiplied it by 1000).
const FIREFOX_MILLISECOND_SCHEMA = 16;
const CHROMIUM_CONFIG_NAMES = [
  'chromium',
  'google-chrome',
  'google-chrome-beta',
  'google-chrome-unstable',
  'chromium-browser',
  'BraveSoftware/Brave-Browser',
  'BraveSoftware/Brave-Browser-Beta',
  'BraveSoftware/Brave-Browser-Dev',
  'BraveSoftware/Brave-Browser-Nightly',
  'microsoft-edge',
  'microsoft-edge-beta',
  'microsoft-edge-dev',
  'vivaldi',
  'vivaldi-snapshot',
];
// Flatpak keeps each browser's config under its app id, in the sandbox XDG_CONFIG_HOME. This layout is not verified on a live system.
const FLATPAK_BROWSER_CONFIGS = [
  ['com.google.Chrome', 'google-chrome'],
  ['org.chromium.Chromium', 'chromium'],
  ['com.brave.Browser', 'BraveSoftware/Brave-Browser'],
  ['com.microsoft.Edge', 'microsoft-edge'],
  ['com.vivaldi.Vivaldi', 'vivaldi'],
];
const EXIT_CODES = {
  usage: 2,
  invalid_browser: 2,
  invalid_domain: 2,
  invalid_profile: 2,
  disabled: 3,
  live_profile: 3,
  live_profile_unknown: 3,
  unsupported_encryption: 3,
  unsupported_platform: 3,
  keyring_unavailable: 3,
  inside_repository: 3,
};
const DEFAULT_FS = { existsSync, mkdirSync, readdirSync, writeFileSync, chmodSync, renameSync, rmSync };
const DEFAULT_CRYPTO = { createDecipheriv, pbkdf2Sync, createHash };

export class CookieExportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CookieExportError';
    this.code = code;
    this.exitCode = EXIT_CODES[code] ?? 1;
  }
}

function defaultRun(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.error || result.status !== 0) throw new Error(`${command} failed`);
  return result.stdout;
}

function normalizeDomain(domain) {
  const name = String(domain ?? '').replace(/^\./, '').toLowerCase();
  if (!DOMAIN.test(name)) throw new CookieExportError('invalid_domain', 'domain must be a host name such as ex.com');
  return name;
}

function inDomain(host, domain) {
  const name = String(host).replace(/^\./, '').toLowerCase();
  return name === domain || name.endsWith(`.${domain}`);
}

function homeDir(env) {
  return env.HOME || homedir();
}

// Directories of the user's own browsers: a profile inside them is the live profile and is refused.
// Chrome-family roots are checked under XDG_CONFIG_HOME and under ~/.config, since each browser honours one of them.
function liveRoots(env) {
  const home = homeDir(env);
  const configs = [...new Set([env.XDG_CONFIG_HOME || join(home, '.config'), join(home, '.config')])];
  return [
    join(home, '.mozilla', 'firefox'),
    ...configs.map((config) => join(config, 'mozilla', 'firefox')),
    join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox'),
    join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox'),
    join(home, 'Library', 'Application Support', 'Firefox'),
    join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Mozilla', 'Firefox'),
    join(home, 'snap', 'chromium', 'common', 'chromium'),
    join(home, 'snap', 'brave', 'current', '.config', 'BraveSoftware', 'Brave-Browser'),
    ...configs.flatMap((config) => CHROMIUM_CONFIG_NAMES.map((name) => join(config, name))),
    ...FLATPAK_BROWSER_CONFIGS.map(([id, name]) => join(home, '.var', 'app', id, 'config', name)),
  ];
}

// WSL reaches the Windows drives under /mnt. The Firefox profiles of each Windows user are live for that user, so their roots
// are listed when the static roots do not match; the profile itself is not read.
function windowsFirefoxRoots(fs) {
  return listDirectory(fs, '/mnt')
    .filter((drive) => /^[a-z]$/i.test(drive))
    .flatMap((drive) => listDirectory(fs, posix.join('/mnt', drive, 'Users')).map((user) => posix.join('/mnt', drive, 'Users', user, 'AppData', 'Roaming', 'Mozilla', 'Firefox')));
}

// The names in `dir`. A missing directory is not a Windows drive. Any other error leaves the live profiles unknown, so the
// export is refused rather than run.
function listDirectory(fs, dir) {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw new CookieExportError('live_profile_unknown', `cannot list ${dir}, so a live Firefox profile of a Windows user cannot be ruled out (${error.code ?? error.message})`);
  }
}

// Windows paths are case-insensitive, and so are the drives under /mnt.
function comparablePath(path) {
  return process.platform === 'win32' || path.startsWith('/mnt/') ? path.toLowerCase() : path;
}

// Links and case are resolved where the path exists; a missing path is compared as written.
function realPath(path) {
  try {
    return realpathSync.native(resolve(path));
  } catch {
    return resolve(path);
  }
}

// The real path of `path` through its nearest existing ancestor, for a directory that is not created yet.
function realPathOfNearest(path) {
  const missing = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      return join(realpathSync.native(current), ...missing);
    } catch {
      // Not there: the next ancestor is resolved, and this name is appended back.
    }
    if (dirname(current) === current) return resolve(path);
    missing.unshift(basename(current));
  }
}

function isLiveProfile(profileDir, env, fs) {
  const target = comparablePath(realPath(profileDir));
  const isUnder = (root) => {
    const live = comparablePath(realPath(root));
    return target === live || target.startsWith(live + sep);
  };
  return liveRoots(env).some(isUnder) || windowsFirefoxRoots(fs).some(isUnder);
}

// better-sqlite3 is native and a plugin install may have no node_modules: it is loaded only when a database is read.
function openDatabase(dbPath) {
  let Database;
  try {
    Database = loadRequire('better-sqlite3');
  } catch (error) {
    throw new CookieExportError('sqlite_unavailable', `better-sqlite3 cannot be loaded (${error.code ?? error.message}); install the plugin dependencies`);
  }
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

// The schema version is in the database header (PRAGMA user_version); a database without one reads as 0.
function firefoxSchemaVersion(db) {
  return Number(db.prepare('PRAGMA user_version').get().user_version);
}

// Firefox keeps the container and the partition of a cookie in originAttributes, such as ^partitionKey=%28https%2Cex.com%29.
// Only the default container is exported: any attribute other than a partition key marks a container cookie (null).
function firefoxOrigin(originAttributes) {
  if (originAttributes === '') return { partitioned: false, site: null };
  const attributes = originAttributes.startsWith('^') ? originAttributes.slice(1).split('&') : [];
  if (attributes.length !== 1 || !attributes[0].startsWith('partitionKey=')) return null;
  let partition;
  try {
    partition = decodeURIComponent(attributes[0].slice('partitionKey='.length));
  } catch {
    return { partitioned: true, site: null };
  }
  // The partition key is (scheme,site) or (scheme,site,port).
  const match = /^\([^,()]+,([^,()]+)(?:,\d+)?\)$/.exec(partition);
  return { partitioned: true, site: match ? match[1] : null };
}

// Chromium keeps the top-level site of a partitioned cookie as a serialized origin, such as https://ex.com.
function chromiumSite(topFrameSite) {
  if (!topFrameSite) return null;
  try {
    return new URL(topFrameSite).hostname;
  } catch {
    return null;
  }
}

function cookieKey(host, name, path) {
  return JSON.stringify([host, name, path]);
}

// A cookie whose expiry is in the past is gone for the browser. A session cookie (-1) does not expire here.
function isExpired(expires) {
  return expires !== -1 && expires * 1000 <= Date.now();
}

// Keeps the unpartitioned cookies and the partitioned ones whose top-level site is the domain or a parent of it, so the
// first-party session of the domain stays. A partitioned copy is dropped when a live unpartitioned cookie has the same key.
// An expired unpartitioned cookie is dropped when a live partitioned copy has the same key, so the export holds one live
// cookie per key.
function keepFirstParty(entries, domain) {
  const plain = new Set(entries.filter((entry) => !entry.partitioned && !entry.expired).map((entry) => entry.key));
  const kept = new Set(entries.filter((entry) => entry.partitioned && entry.site !== null && inDomain(domain, entry.site) && !plain.has(entry.key)));
  const live = new Set([...kept].filter((entry) => !entry.expired).map((entry) => entry.key));
  return entries.filter((entry) => (entry.partitioned ? kept.has(entry) : !(entry.expired && live.has(entry.key))));
}

function readFirefox(profileDir, domain, fs) {
  const dbPath = join(profileDir, 'cookies.sqlite');
  if (!fs.existsSync(dbPath)) throw new CookieExportError('no_database', 'no cookies.sqlite in the profile directory');
  const db = openDatabase(dbPath);
  try {
    const scale = firefoxSchemaVersion(db) >= FIREFOX_MILLISECOND_SCHEMA ? 1000 : 1;
    const rows = db.prepare('SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite, originAttributes FROM moz_cookies').all();
    const entries = rows.filter((row) => inDomain(row.host, domain)).flatMap((row) => {
      const origin = firefoxOrigin(row.originAttributes);
      return origin ? [{ ...origin, key: cookieKey(row.host, row.name, row.path), expired: isExpired(row.expiry > 0 ? Math.floor(row.expiry / scale) : -1), row }] : [];
    });
    return keepFirstParty(entries, domain).map(({ row }) => ({
      name: row.name,
      value: row.value,
      domain: row.host,
      path: row.path,
      expires: row.expiry > 0 ? Math.floor(row.expiry / scale) : -1,
      httpOnly: Boolean(row.isHttpOnly),
      secure: Boolean(row.isSecure),
      sameSite: SAME_SITE[row.sameSite] ?? 'Lax',
    }));
  } finally {
    db.close();
  }
}

function chromiumDatabase(profileDir, fs) {
  for (const candidate of [join(profileDir, 'Network', 'Cookies'), join(profileDir, 'Cookies')]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new CookieExportError('no_database', 'no Cookies database in the profile directory');
}

// Chrome and Chromium keep the v11 key under different keyring applications, and the profile path does not say which one
// wrote the cookie: both keys are tried. Each application is looked up at most once, and only when a v11 value exists.
const V11_KEYRING_APPLICATIONS = ['chrome', 'chromium'];

// Candidate keys per encryption prefix, derived on first use.
function chromiumKeys(crypto, run) {
  const cache = new Map();
  return (prefix) => {
    if (!cache.has(prefix)) {
      const passwords = prefix === 'v11' ? keyringPasswords(run) : [CHROMIUM_V10_PASSWORD];
      cache.set(prefix, passwords.map((password) => crypto.pbkdf2Sync(password, CHROMIUM_SALT, 1, 16, 'sha1')));
    }
    return cache.get(prefix);
  };
}

function keyringPasswords(run) {
  const passwords = V11_KEYRING_APPLICATIONS.map((application) => keyringPassword(run, application)).filter((password) => password !== '');
  if (passwords.length === 0) throw new CookieExportError('keyring_unavailable', 'the system keyring has no chrome or chromium Safe Storage key');
  return passwords;
}

// The keyring password of one application, or '' when the keyring has none.
function keyringPassword(run, application) {
  try {
    return run('secret-tool', ['lookup', 'application', application]).trim();
  } catch {
    return '';
  }
}

function chromiumValue(row, keyFor, crypto, hashed) {
  const encrypted = row.encrypted_value ? Buffer.from(row.encrypted_value) : Buffer.alloc(0);
  if (encrypted.length === 0) return row.value ?? '';
  const prefix = encrypted.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') {
    throw new CookieExportError('unsupported_encryption', `cookie ${row.name} uses an unknown encryption prefix`);
  }
  // The first candidate key whose plaintext has the known shape is the key the browser used.
  for (const key of keyFor(prefix)) {
    const value = decryptValue(encrypted.subarray(3), key, row.host_key, crypto, hashed);
    if (value !== null) return value;
  }
  throw new CookieExportError('unsupported_encryption', `cookie ${row.name} does not decrypt with a known key and scheme`);
}

// The text of one candidate key, or null when the key does not give the known shape.
function decryptValue(encrypted, key, hostKey, crypto, hashed) {
  let plain;
  try {
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, CHROMIUM_IV);
    plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  } catch {
    return null;
  }
  let value = plain;
  if (hashed) {
    // From schema version 24 the plaintext starts with the SHA-256 of the host key.
    const digest = crypto.createHash('sha256').update(hostKey).digest();
    if (plain.length < digest.length || !plain.subarray(0, digest.length).equals(digest)) return null;
    value = plain.subarray(digest.length);
  }
  // RFC 6265 cookie values are printable ASCII. Other bytes mean the key or the scheme differs.
  const text = value.toString('latin1');
  return /^[\x20-\x7e]*$/.test(text) ? text : null;
}

function chromiumExpires(expiresUtc) {
  if (!expiresUtc) return -1;
  return Math.floor(Number(expiresUtc) / 1e6 - WEBKIT_EPOCH_OFFSET_SECONDS);
}

// The schema version is in the meta table; a database without one predates version 24.
function chromiumSchemaVersion(db) {
  try {
    return Number(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value ?? 0);
  } catch {
    return 0;
  }
}

function readChromium(profileDir, domain, { fs, crypto, run, platform }) {
  if (platform !== 'linux') {
    throw new CookieExportError('unsupported_platform', 'Chromium cookies are read on Linux only; macOS and Windows schemes are not supported yet');
  }
  const dbPath = chromiumDatabase(profileDir, fs);
  const db = openDatabase(dbPath);
  try {
    const hashed = chromiumSchemaVersion(db) >= CHROMIUM_HASHED_SCHEMA;
    const columns = db.prepare('PRAGMA table_info(cookies)').all().map((column) => column.name);
    // The partition column exists from a later schema; without it every cookie is unpartitioned.
    const site = columns.includes('top_frame_site_key') ? 'top_frame_site_key' : "'' AS top_frame_site_key";
    const rows = db.prepare(`SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, ${site} FROM cookies`).all();
    const keyFor = chromiumKeys(crypto, run);
    const entries = rows.filter((row) => inDomain(row.host_key, domain)).map((row) => ({
      partitioned: Boolean(row.top_frame_site_key),
      site: chromiumSite(row.top_frame_site_key),
      key: cookieKey(row.host_key, row.name, row.path),
      expired: isExpired(chromiumExpires(row.expires_utc)),
      row,
    }));
    return keepFirstParty(entries, domain).map(({ row }) => ({
      name: row.name,
      value: chromiumValue(row, keyFor, crypto, hashed),
      domain: row.host_key,
      path: row.path,
      expires: chromiumExpires(row.expires_utc),
      httpOnly: Boolean(row.is_httponly),
      secure: Boolean(row.is_secure),
      sameSite: SAME_SITE[row.samesite] ?? 'Lax',
    }));
  } finally {
    db.close();
  }
}

/**
 * Read the cookies of `domain` (and its subdomains) from a browser profile. Returns Playwright cookie objects.
 * Throws CookieExportError; nothing is read before the switch, the domain and the live-profile checks pass.
 */
export function readCookies({
  browser,
  profileDir,
  domain,
  env = process.env,
  platform = process.platform,
  fs = DEFAULT_FS,
  crypto = DEFAULT_CRYPTO,
  run = defaultRun,
}) {
  if (env.OMC_COOKIE_EXPORT !== '1') throw new CookieExportError('disabled', 'cookie export is off: set OMC_COOKIE_EXPORT=1');
  if (browser !== 'firefox' && browser !== 'chromium') throw new CookieExportError('invalid_browser', 'browser must be firefox or chromium');
  const name = normalizeDomain(domain);
  if (typeof profileDir !== 'string' || profileDir === '') throw new CookieExportError('invalid_profile', '--profile is required');
  if (isLiveProfile(profileDir, env, fs)) {
    throw new CookieExportError(
      'live_profile',
      'the profile is a live browser profile of this user; use a dedicated automation profile, or attach to the running browser over CDP (browser.profiles mode "attach")',
    );
  }
  return browser === 'firefox'
    ? readFirefox(profileDir, name, fs)
    : readChromium(profileDir, name, { fs, crypto, run, platform });
}

// The git worktree root of `dir` (a directory that holds .git), or null.
function gitRootOf(dir, fs) {
  for (let current = dir; ; current = dirname(current)) {
    if (fs.existsSync(join(current, '.git'))) return current;
    if (dirname(current) === current) return null;
  }
}

function isInside(path, root) {
  return path === root || path.startsWith(root + sep);
}

/** Read the cookies and write them as a Playwright storage state (0600). Returns the file path and the cookie count. */
export function exportCookies(options) {
  const { env = process.env, fs = DEFAULT_FS } = options;
  const cookies = readCookies(options);
  const name = normalizeDomain(options.domain);
  if (cookies.length === 0) {
    // Nothing is written, so a previous export of the domain is kept.
    throw new CookieExportError('no_cookies', `no cookie of ${name} in the profile; nothing written`);
  }
  // The XDG Base Directory spec ignores a relative XDG_STATE_HOME.
  const stateHome = isAbsolute(env.XDG_STATE_HOME ?? '') ? env.XDG_STATE_HOME : join(homeDir(env), '.local', 'state');
  const dir = join(stateHome, 'omc', 'cookies');
  const repo = gitRootOf(process.cwd(), fs);
  if (repo && isInside(realPathOfNearest(dir), realPath(repo))) {
    throw new CookieExportError('inside_repository', 'the cookie file would be written inside the git worktree of the working directory; set XDG_STATE_HOME outside it');
  }
  const file = join(dir, `${name}.json`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  // Written beside the file and renamed over it: a link at the file's path is replaced, never written through.
  const temp = join(dir, `.${name}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, `${JSON.stringify({ cookies, origins: [] }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  return { file, count: cookies.length };
}

const USAGE = 'usage: cookie-export.mjs --browser <firefox|chromium> --profile <dir> --domain <domain>';
const FLAGS = new Map([['--browser', 'browser'], ['--profile', 'profile'], ['--domain', 'domain']]);

function parseArgs(argv) {
  const options = { browser: undefined, profile: undefined, domain: undefined };
  for (let index = 0; index < argv.length; index++) {
    const key = FLAGS.get(argv[index]);
    if (!key) throw new CookieExportError('usage', `unknown argument: ${argv[index]}`);
    if (argv[index + 1] === undefined) throw new CookieExportError('usage', `${argv[index]} needs a value`);
    options[key] = argv[++index];
  }
  if (!options.browser || !options.profile || !options.domain) throw new CookieExportError('usage', 'browser, profile and domain are required');
  return options;
}

export function main(argv, { env = process.env, out = (line) => console.log(line), err = (line) => console.error(line) } = {}) {
  try {
    const options = parseArgs(argv);
    const { file, count } = exportCookies({ browser: options.browser, profileDir: options.profile, domain: options.domain, env });
    out(`cookie-export: wrote ${file} (${count} cookies)`);
    return 0;
  } catch (error) {
    if (!(error instanceof CookieExportError)) {
      err(`cookie-export: failed: ${error.message}`);
      return 1;
    }
    err(`cookie-export: ${error.code}: ${error.message}`);
    if (error.code === 'usage') err(USAGE);
    return error.exitCode;
  }
}

const invokedDirectly = process.argv[1] && realPath(process.argv[1]) === realPath(SCRIPT_PATH);
if (invokedDirectly) {
  hardenWindowsExeSearch();
  process.exitCode = main(process.argv.slice(2));
}
