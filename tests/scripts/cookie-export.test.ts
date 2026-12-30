/**
 * Cookie export for the controlled browser: scripts/cookie-export.mjs and the storageState and
 * executablePath profile fields in scripts/lib/browser-profiles.mjs.
 *
 * Profiles are built in a temporary directory with HOME substituted, so no real browser profile is
 * read. Chromium values are encrypted here with the Linux v10 key and with a keyring key that the
 * test injects through `run`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import * as nodeFs from 'node:fs';
import { exportCookies, readCookies } from '../../scripts/cookie-export.mjs';
import { buildMcpArgs, buildPlaywrightArgs, CHROME_DEVTOOLS_MCP_VERSION, loadBrowserProfiles, readBrowserProfiles } from '../../scripts/lib/browser-profiles.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(REPO, 'scripts', 'cookie-export.mjs');
const CHROMIUM_IV = Buffer.alloc(16, 0x20);
const V10_KEY = pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');

let root: string;
let home: string;
let env: Record<string, string>;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-cookie-export-'));
  home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  env = { HOME: home, OMC_COOKIE_EXPORT: '1' };
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function chromiumEncrypt(plain: Buffer, key: Buffer, prefix = 'v10'): Buffer {
  const cipher = createCipheriv('aes-128-cbc', key, CHROMIUM_IV);
  return Buffer.concat([Buffer.from(prefix, 'latin1'), cipher.update(plain), cipher.final()]);
}

interface FirefoxRow { host: string; name: string; value: string; expiry?: number; sameSite?: number; originAttributes?: string }

// `version` is PRAGMA user_version: from 16 on Firefox keeps expiry in milliseconds, before it in seconds.
function makeFirefoxProfile(dir: string, rows: FirefoxRow[], version = 16): void {
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'cookies.sqlite'));
  db.exec("CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER, originAttributes TEXT NOT NULL DEFAULT '')");
  db.pragma(`user_version = ${version}`);
  const insert = db.prepare('INSERT INTO moz_cookies VALUES (?,?,?,?,?,?,?,?,?)');
  for (const row of rows) insert.run(row.name, row.value, row.host, '/', row.expiry ?? 0, 1, 1, row.sameSite ?? 0, row.originAttributes ?? '');
  db.close();
}

interface ChromiumRow { host: string; name: string; encrypted: Buffer; expiresUtc?: number; sameSite?: number; topFrameSite?: string }

// `version` writes the meta table with the schema version; without it the database has no meta table, as before version 24.
function makeChromiumProfile(dir: string, rows: ChromiumRow[], version?: number, file = 'Cookies'): void {
  const path = join(dir, file);
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, top_frame_site_key TEXT)');
  if (version !== undefined) {
    db.exec('CREATE TABLE meta (key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)');
    db.prepare('INSERT INTO meta VALUES (?,?)').run('version', String(version));
  }
  const insert = db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?,?)');
  for (const row of rows) insert.run(row.host, row.name, '', row.encrypted, '/', row.expiresUtc ?? 0, 1, 1, row.sameSite ?? -1, row.topFrameSite ?? '');
  db.close();
}

interface SpyFs {
  calls: string[];
  fs: Pick<typeof nodeFs, 'existsSync' | 'mkdirSync' | 'writeFileSync' | 'chmodSync'>;
}

function spyFs(): SpyFs {
  const calls: string[] = [];
  const fs = {
    existsSync: (path: string) => { calls.push(`existsSync ${path}`); return nodeFs.existsSync(path); },
    mkdirSync: (...args: Parameters<typeof nodeFs.mkdirSync>) => { calls.push('mkdirSync'); return nodeFs.mkdirSync(...args); },
    writeFileSync: (...args: Parameters<typeof nodeFs.writeFileSync>) => { calls.push('writeFileSync'); return nodeFs.writeFileSync(...args); },
    chmodSync: (...args: Parameters<typeof nodeFs.chmodSync>) => { calls.push('chmodSync'); return nodeFs.chmodSync(...args); },
  };
  return { calls, fs };
}

function refusalCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('cookie export from a dedicated browser profile', () => {
  it('writes the Firefox cookies of the domain as a Playwright storage state with mode 0600', () => {
    const profile = join(root, 'profiles', 'ff-automation');
    makeFirefoxProfile(profile, [
      { host: '.ex.com', name: 'sid', value: 'abc' },
      { host: 'other.org', name: 'x', value: 'y' },
    ]);
    const { file } = exportCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env });
    expect(file).toBe(join(home, '.local', 'state', 'omc', 'cookies', 'ex.com.json'));
    const state = JSON.parse(readFileSync(file, 'utf8'));
    expect(state).toEqual({
      cookies: [{ name: 'sid', value: 'abc', domain: '.ex.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'None' }],
      origins: [],
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('reads a Chromium v10 cookie with the Linux test key', () => {
    const profile = join(root, 'profiles', 'cr-automation');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), V10_KEY) }]);
    const cookies = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' });
    expect(cookies).toEqual([expect.objectContaining({ name: 'sid', value: 'abc', domain: '.ex.com', secure: true, httpOnly: true })]);
  });

  it('reads a Chromium v10 cookie from schema version 24, whose plaintext starts with the SHA-256 of its host', () => {
    const profile = join(root, 'profiles', 'cr-hash');
    const hostHash = createHash('sha256').update('.ex.com').digest();
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.concat([hostHash, Buffer.from('abc')]), V10_KEY) }], 24);
    const cookies = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' });
    expect(cookies).toEqual([expect.objectContaining({ name: 'sid', value: 'abc', domain: '.ex.com' })]);
  });

  it('refuses a version 24 cookie whose 32-byte prefix is not the SHA-256 of its host', () => {
    const profile = join(root, 'profiles', 'cr-hash-mismatch');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.concat([randomBytes(32), Buffer.from('abc')]), V10_KEY) }], 24);
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' }))).toBe('unsupported_encryption');
  });

  it('reads a Chromium v11 cookie with the key from the system keyring', () => {
    const profile = join(root, 'profiles', 'cr-keyring');
    const keyringKey = pbkdf2Sync('kr-secret', 'saltysalt', 1, 16, 'sha1');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), keyringKey, 'v11') }]);
    const commands: string[][] = [];
    const run = (command: string, args: string[]) => {
      commands.push([command, ...args]);
      return 'kr-secret\n';
    };
    const cookies = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run });
    expect(cookies[0]).toMatchObject({ name: 'sid', value: 'abc' });
    expect(commands).toEqual([['secret-tool', 'lookup', 'application', 'chrome'], ['secret-tool', 'lookup', 'application', 'chromium']]);
  });

  it('refuses a Chromium v11 cookie when the keyring gives no key', () => {
    const profile = join(root, 'profiles', 'cr-no-keyring');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), V10_KEY, 'v11') }]);
    const run = () => {
      throw new Error('no secret service');
    };
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run }))).toBe('keyring_unavailable');
    const empty = () => '\n';
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run: empty }))).toBe('keyring_unavailable');
  });

  it('refuses an encryption prefix it does not know instead of guessing', () => {
    const profile = join(root, 'profiles', 'cr-unknown-prefix');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: Buffer.from('v99not-a-real-cipher-text') }]);
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' }))).toBe('unsupported_encryption');
  });

  it('refuses a value whose decrypted bytes are not text, as a changed scheme would produce', () => {
    const profile = join(root, 'profiles', 'cr-binary-prefix');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.concat([randomBytes(32), Buffer.from('abc')]), V10_KEY) }]);
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' }))).toBe('unsupported_encryption');
  });

  it('refuses Chromium on macOS and Windows until their schemes are probed', () => {
    const profile = join(root, 'profiles', 'cr-darwin');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), V10_KEY) }]);
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'darwin' }))).toBe('unsupported_platform');
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'win32' }))).toBe('unsupported_platform');
  });

  it('refuses a live profile of the user without reading any database', () => {
    const firefoxLive = join(home, '.mozilla', 'firefox', 'abc.default');
    const chromiumLive = join(home, '.config', 'chromium', 'Default');
    makeFirefoxProfile(firefoxLive, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    makeChromiumProfile(chromiumLive, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), V10_KEY) }]);
    for (const [browser, profileDir] of [['firefox', firefoxLive], ['chromium', chromiumLive]] as const) {
      const spy = spyFs();
      const runCalls: string[] = [];
      const run = () => {
        runCalls.push('run');
        return '';
      };
      expect(refusalCode(() => readCookies({ browser, profileDir, domain: 'ex.com', env, platform: 'linux', fs: spy.fs, run }))).toBe('live_profile');
      expect(spy.calls).toEqual([]);
      expect(runCalls).toEqual([]);
    }
  });

  it('refuses a live profile reached through a link, a non-normalised path, a snap or Flatpak root, or another browser of the user', () => {
    const live = join(home, '.mozilla', 'firefox', 'links.default');
    makeFirefoxProfile(live, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const links = join(root, 'links');
    mkdirSync(links, { recursive: true });
    symlinkSync(live, join(links, 'ff-link'));
    const cases: Array<['firefox' | 'chromium', string]> = [
      ['firefox', `${live}/`],
      ['firefox', join(home, '.mozilla', 'firefox', 'abc.default', '..', 'abc.default')],
      ['firefox', join(links, 'ff-link')],
      ['firefox', join(home, 'snap', 'firefox', 'common', '.mozilla', 'firefox', 'abc.default')],
      ['firefox', join(home, '.var', 'app', 'org.mozilla.firefox', '.mozilla', 'firefox', 'abc.default')],
      ['chromium', join(home, '.config', 'google-chrome', 'Default')],
      ['chromium', join(home, '.config', 'chromium-browser', 'Default')],
      ['chromium', join(home, '.config', 'BraveSoftware', 'Brave-Browser', 'Default')],
      ['chromium', join(home, '.config', 'microsoft-edge', 'Default')],
      ['chromium', join(home, '.config', 'vivaldi', 'Default')],
      ['chromium', join(home, 'snap', 'chromium', 'common', 'chromium', 'Default')],
      ['chromium', join(home, '.config', 'google-chrome-beta', 'Default')],
      ['chromium', join(home, '.config', 'BraveSoftware', 'Brave-Browser-Beta', 'Default')],
      ['chromium', join(home, '.config', 'microsoft-edge-dev', 'Default')],
      ['chromium', join(home, '.var', 'app', 'com.google.Chrome', 'config', 'google-chrome', 'Default')],
      ['chromium', join(home, '.config', 'microsoft-edge-beta', 'Default')],
      ['chromium', join(home, '.config', 'BraveSoftware', 'Brave-Browser-Dev', 'Default')],
      ['chromium', join(home, '.config', 'BraveSoftware', 'Brave-Browser-Nightly', 'Default')],
      ['chromium', join(home, '.config', 'vivaldi-snapshot', 'Default')],
      ['chromium', join(home, 'snap', 'brave', 'current', '.config', 'BraveSoftware', 'Brave-Browser', 'Default')],
      ['chromium', join(home, '.var', 'app', 'com.vivaldi.Vivaldi', 'config', 'vivaldi', 'Default')],
      ['chromium', join(home, '.config', 'opera', 'Default')],
      ['chromium', join(home, '.config', 'opera')],
      ['chromium', join(home, '.config', 'opera-beta', 'Default')],
      ['chromium', join(home, '.config', 'opera-developer', 'Default')],
      ['chromium', join(home, 'snap', 'opera', 'current', '.config', 'opera', 'Default')],
      ['chromium', join(home, '.var', 'app', 'com.opera.Opera', 'config', 'opera', 'Default')],
    ];
    for (const [browser, profileDir] of cases) {
      expect(refusalCode(() => readCookies({ browser, profileDir, domain: 'ex.com', env, platform: 'linux' })), profileDir).toBe('live_profile');
    }
    const xdg = { ...env, XDG_CONFIG_HOME: join(root, 'xdg') };
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: join(root, 'xdg', 'google-chrome', 'Default'), domain: 'ex.com', env: xdg, platform: 'linux' }))).toBe('live_profile');
  });

  it('refuses a live Firefox profile of macOS and Windows, whatever the platform the export runs on', () => {
    const macLive = join(home, 'Library', 'Application Support', 'Firefox', 'Profiles', 'mac.default');
    const winEnv = { ...env, APPDATA: join(root, 'appdata') };
    const winLive = join(winEnv.APPDATA, 'Mozilla', 'Firefox', 'Profiles', 'win.default');
    makeFirefoxProfile(macLive, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    makeFirefoxProfile(winLive, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    expect(refusalCode(() => readCookies({ browser: 'firefox', profileDir: macLive, domain: 'ex.com', env, platform: 'darwin' }))).toBe('live_profile');
    expect(refusalCode(() => readCookies({ browser: 'firefox', profileDir: winLive, domain: 'ex.com', env: winEnv, platform: 'win32' }))).toBe('live_profile');
  });

  it('refuses a live Firefox profile of a Windows user at any mount point, whatever the case of its segments', () => {
    for (const profileDir of [
      '/mnt/c/Users/alice/AppData/Roaming/Mozilla/Firefox/abc.default',
      '/mnt/dane/Users/alice/AppData/Roaming/Mozilla/Firefox/abc.default',
      '/c/Users/alice/AppData/Roaming/Mozilla/Firefox/abc.default',
      '/windows/c/Users/alice/AppData/Roaming/Mozilla/Firefox/abc.default',
      '/mnt/C/USERS/Alice/appdata/roaming/mozilla/firefox/abc.default',
    ]) {
      expect(refusalCode(() => readCookies({ browser: 'firefox', profileDir, domain: 'ex.com', env })), profileDir).toBe('live_profile');
    }
  });

  it('refuses the Microsoft Store Firefox profile under LocalCache, and a plain path that links to a Windows profile', () => {
    const store = '/mnt/c/Users/alice/AppData/Local/Packages/Mozilla.Firefox_n80bbvh6b1yt2/LocalCache/Roaming/Mozilla/Firefox/abc.default';
    expect(refusalCode(() => readCookies({ browser: 'firefox', profileDir: store, domain: 'ex.com', env })), store).toBe('live_profile');
    const winProfile = join(root, 'win', 'AppData', 'Roaming', 'Mozilla', 'Firefox', 'abc.default');
    makeFirefoxProfile(winProfile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const link = join(root, 'plain-link');
    symlinkSync(winProfile, link, 'junction');
    expect(refusalCode(() => readCookies({ browser: 'firefox', profileDir: link, domain: 'ex.com', env })), link).toBe('live_profile');
  });

  it('exports a plain profile, and a path that only shares some of the segments with a Windows profile', () => {
    for (const rel of [
      join('plain', 'abc.default'),
      join('Mozilla', 'Firefox', 'abc.default'),
      join('Roaming', 'Mozilla', 'Firefoxy', 'abc.default'),
      join('roaming-mozilla', 'Firefox', 'abc.default'),
    ]) {
      const profile = join(root, 'profiles', rel);
      makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
      expect(readCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env }), profile).toEqual([expect.objectContaining({ name: 'sid' })]);
    }
  });

  it('refuses every export without OMC_COOKIE_EXPORT=1 and reads nothing', () => {
    const profile = join(root, 'profiles', 'ff-disabled');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const spy = spyFs();
    expect(refusalCode(() => exportCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env: { HOME: home }, fs: spy.fs }))).toBe('disabled');
    expect(spy.calls).toEqual([]);
  });

  it('rejects a domain that is not a plain host name, because it names the output file', () => {
    const profile = join(root, 'profiles', 'ff-domain');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    expect(refusalCode(() => exportCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com/../../x', env }))).toBe('invalid_domain');
  });

  it('refuses each invalid domain name and accepts plain host names', () => {
    const profile = join(root, 'profiles', 'ff-domain-table');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const invalid = ['', '.', '..', '..ex.com', 'ex..com', 'ex.com.', 'ex com', ' ex.com', 'ex.com\\..\\x', 'ex.com\u0000', 'ex.com/..', 'a\\b.com', 'ünicode.com'];
    for (const domain of invalid) {
      expect(refusalCode(() => readCookies({ browser: 'firefox', profileDir: profile, domain, env })), JSON.stringify(domain)).toBe('invalid_domain');
    }
    for (const domain of ['ex.com', 'a.b.ex.com', 'EX.com']) {
      expect(refusalCode(() => readCookies({ browser: 'firefox', profileDir: profile, domain, env })), domain).toBeUndefined();
    }
  });

  it('exports the cookies of the domain and its subdomains, not of hosts that only contain its name', () => {
    const profile = join(root, 'profiles', 'ff-hosts');
    makeFirefoxProfile(profile, [
      { host: '.ex.com', name: 'apex', value: '1' },
      { host: 'a.ex.com', name: 'sub', value: '2' },
      { host: 'evilex.com', name: 'suffix', value: '3' },
      { host: 'ex.com.evil.org', name: 'prefix', value: '4' },
      { host: 'notex.com', name: 'other', value: '5' },
    ]);
    const names = readCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env }).map((cookie) => cookie.name);
    expect(names).toEqual(['apex', 'sub']);
  });

  it('converts a real expiry and maps SameSite Lax and Strict for both browsers', () => {
    const expiry = 2000000000;
    const expected = [
      expect.objectContaining({ name: 'lax', expires: expiry, sameSite: 'Lax' }),
      expect.objectContaining({ name: 'strict', expires: expiry, sameSite: 'Strict' }),
    ];
    const firefoxProfile = join(root, 'profiles', 'ff-expiry');
    makeFirefoxProfile(firefoxProfile, [
      { host: '.ex.com', name: 'lax', value: 'a', expiry, sameSite: 1 },
      { host: '.ex.com', name: 'strict', value: 'b', expiry, sameSite: 2 },
    ], 15);
    expect(readCookies({ browser: 'firefox', profileDir: firefoxProfile, domain: 'ex.com', env })).toEqual(expected);
    const expiresUtc = (expiry + 11644473600) * 1e6;
    const chromiumProfile = join(root, 'profiles', 'cr-expiry');
    makeChromiumProfile(chromiumProfile, [
      { host: '.ex.com', name: 'lax', encrypted: chromiumEncrypt(Buffer.from('a'), V10_KEY), expiresUtc, sameSite: 1 },
      { host: '.ex.com', name: 'strict', encrypted: chromiumEncrypt(Buffer.from('b'), V10_KEY), expiresUtc, sameSite: 2 },
    ]);
    expect(readCookies({ browser: 'chromium', profileDir: chromiumProfile, domain: 'ex.com', env, platform: 'linux' })).toEqual(expected);
  });

  it('reads a Firefox expiry in milliseconds from schema 16 on, and in seconds before it', () => {
    const seconds = 2000000000;
    const before = join(root, 'profiles', 'ff-schema-15');
    makeFirefoxProfile(before, [{ host: '.ex.com', name: 'sid', value: 'a', expiry: seconds }], 15);
    expect(readCookies({ browser: 'firefox', profileDir: before, domain: 'ex.com', env })).toEqual([expect.objectContaining({ expires: seconds })]);
    const current = join(root, 'profiles', 'ff-schema-16');
    makeFirefoxProfile(current, [{ host: '.ex.com', name: 'sid', value: 'a', expiry: seconds * 1000 }], 16);
    expect(readCookies({ browser: 'firefox', profileDir: current, domain: 'ex.com', env })).toEqual([expect.objectContaining({ expires: seconds })]);
  });

  it('refuses a live Firefox profile under $XDG_CONFIG_HOME/mozilla/firefox', () => {
    const xdgEnv = { ...env, XDG_CONFIG_HOME: join(root, 'xdg-config') };
    const live = join(xdgEnv.XDG_CONFIG_HOME, 'mozilla', 'firefox', 'abc.default');
    makeFirefoxProfile(live, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    expect(refusalCode(() => readCookies({ browser: 'firefox', profileDir: live, domain: 'ex.com', env: xdgEnv }))).toBe('live_profile');
  });

  it('reads a Google Chrome v11 cookie with the key that Chrome stores under application chrome', () => {
    const profile = join(root, 'profiles', 'google-chrome', 'Default');
    const chromeKey = pbkdf2Sync('chrome-secret', 'saltysalt', 1, 16, 'sha1');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), chromeKey, 'v11') }]);
    const commands: string[][] = [];
    const run = (command: string, args: string[]) => {
      commands.push([command, ...args]);
      return args.at(-1) === 'chrome' ? 'chrome-secret\n' : '';
    };
    const cookies = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run });
    expect(cookies[0]).toMatchObject({ name: 'sid', value: 'abc' });
    expect(commands).toEqual([['secret-tool', 'lookup', 'application', 'chrome'], ['secret-tool', 'lookup', 'application', 'chromium']]);
  });

  it('reads a v11 cookie of a profile outside any google-chrome path with the chrome key alone', () => {
    const profile = join(root, 'profiles', 'automation', 'Default');
    const chromeKey = pbkdf2Sync('chrome-only', 'saltysalt', 1, 16, 'sha1');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), chromeKey, 'v11') }]);
    const applications: string[] = [];
    const run = (_command: string, args: string[]) => {
      const application = args.at(-1) ?? '';
      applications.push(application);
      return application === 'chrome' ? 'chrome-only\n' : '';
    };
    const cookies = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run });
    expect(cookies).toEqual([expect.objectContaining({ name: 'sid', value: 'abc' })]);
    expect(applications).toEqual(['chrome', 'chromium']);
  });

  it('reads a v11 cookie of a profile outside any google-chrome path with the chromium key alone', () => {
    const profile = join(root, 'profiles', 'automation-chromium', 'Default');
    const chromiumKey = pbkdf2Sync('chromium-only', 'saltysalt', 1, 16, 'sha1');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), chromiumKey, 'v11') }]);
    const run = (_command: string, args: string[]) => (args.at(-1) === 'chromium' ? 'chromium-only\n' : '');
    expect(readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run })).toEqual([expect.objectContaining({ name: 'sid', value: 'abc' })]);
  });

  it('reads v11 cookies encrypted under either keyring key when both are stored, looking each one up once', () => {
    const profile = join(root, 'profiles', 'automation-both', 'Default');
    const chromeKey = pbkdf2Sync('both-chrome', 'saltysalt', 1, 16, 'sha1');
    const chromiumKey = pbkdf2Sync('both-chromium', 'saltysalt', 1, 16, 'sha1');
    makeChromiumProfile(profile, [
      { host: '.ex.com', name: 'by-chrome', encrypted: chromiumEncrypt(Buffer.from('c1'), chromeKey, 'v11') },
      { host: '.ex.com', name: 'by-chromium', encrypted: chromiumEncrypt(Buffer.from('c2'), chromiumKey, 'v11') },
    ]);
    const secrets: Record<string, string> = { chrome: 'both-chrome\n', chromium: 'both-chromium\n' };
    const applications: string[] = [];
    const run = (_command: string, args: string[]) => {
      const application = args.at(-1) ?? '';
      applications.push(application);
      return secrets[application] ?? '';
    };
    const cookies = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run });
    expect(cookies.map((cookie) => [cookie.name, cookie.value]).sort()).toEqual([['by-chrome', 'c1'], ['by-chromium', 'c2']]);
    expect(applications).toEqual(['chrome', 'chromium']);
  });

  it('refuses a v11 cookie that neither keyring key decrypts', () => {
    const profile = join(root, 'profiles', 'automation-neither', 'Default');
    const otherKey = pbkdf2Sync('neither', 'saltysalt', 1, 16, 'sha1');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), otherKey, 'v11') }]);
    const run = () => 'some-other-secret\n';
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run }))).toBe('unsupported_encryption');
  });

  it('does not query the keyring for a profile without a v11 value', () => {
    const profile = join(root, 'profiles', 'v10-only', 'Default');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), V10_KEY) }]);
    const run = () => {
      throw new Error('the keyring must not be queried');
    };
    expect(readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run })).toEqual([expect.objectContaining({ value: 'abc' })]);
  });

  it('tightens the mode of an existing export file and of its directory', () => {
    const modesEnv = { HOME: join(root, 'home-modes'), OMC_COOKIE_EXPORT: '1' };
    const profile = join(root, 'profiles', 'ff-modes');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const dir = join(modesEnv.HOME, '.local', 'state', 'omc', 'cookies');
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    const old = join(dir, 'ex.com.json');
    writeFileSync(old, '{}');
    chmodSync(old, 0o644);
    const { file } = exportCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env: modesEnv });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('reports a missing better-sqlite3 as a clean failure, and the switch check does not need it', () => {
    // A copy outside the repository has no node_modules, as in a plugin install.
    const copy = join(root, 'no-modules');
    mkdirSync(join(copy, 'lib'), { recursive: true });
    copyFileSync(SCRIPT, join(copy, 'cookie-export.mjs'));
    copyFileSync(join(REPO, 'scripts', 'lib', 'windows-search.mjs'), join(copy, 'lib', 'windows-search.mjs'));
    const profile = join(root, 'profiles', 'ff-no-modules');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const cli = (args: string[], cliEnv: Record<string, string>) => spawnSync(process.execPath, [join(copy, 'cookie-export.mjs'), ...args], {
      env: cliEnv,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const disabled = cli(['--browser', 'firefox', '--profile', profile, '--domain', 'ex.com'], { HOME: home });
    expect(disabled.status, disabled.stderr).toBe(3);
    expect(disabled.stderr).toContain('disabled');
    const failed = cli(['--browser', 'firefox', '--profile', profile, '--domain', 'ex.com'], env);
    expect(failed.status, failed.stderr).toBe(1);
    expect(failed.stderr).toContain('better-sqlite3');
  });

  it('replaces a link at the export path instead of writing through it', () => {
    const linkEnv = { HOME: join(root, 'home-file-link'), OMC_COOKIE_EXPORT: '1' };
    const profile = join(root, 'profiles', 'ff-file-link');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const dir = join(linkEnv.HOME, '.local', 'state', 'omc', 'cookies');
    mkdirSync(dir, { recursive: true });
    const victim = join(root, 'victim.json');
    writeFileSync(victim, 'victim');
    chmodSync(victim, 0o644);
    symlinkSync(victim, join(dir, 'ex.com.json'));
    const { file } = exportCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env: linkEnv });
    expect(readFileSync(victim, 'utf8')).toBe('victim');
    expect(statSync(victim).mode & 0o777).toBe(0o644);
    expect(lstatSync(file).isSymbolicLink()).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8')).cookies).toHaveLength(1);
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('runs through a symlink to the script directory', () => {
    const link = join(root, 'linked-scripts');
    symlinkSync(join(REPO, 'scripts'), link, 'dir');
    const profile = join(root, 'profiles', 'ff-link');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const result = spawnSync(process.execPath, [join(link, 'cookie-export.mjs'), '--browser', 'firefox', '--profile', profile, '--domain', 'ex.com'], {
      env: { HOME: join(root, 'home-link'), OMC_COOKIE_EXPORT: '1' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('cookie-export: wrote');
  });

  it('refuses an export with no cookie of the domain and writes nothing', () => {
    const profile = join(root, 'profiles', 'ff-empty');
    makeFirefoxProfile(profile, [{ host: 'other.org', name: 'x', value: 'y' }]);
    const emptyEnv = { HOME: join(root, 'home-empty'), OMC_COOKIE_EXPORT: '1' };
    expect(refusalCode(() => exportCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env: emptyEnv }))).toBe('no_cookies');
    expect(existsSync(join(emptyEnv.HOME, '.local', 'state', 'omc', 'cookies', 'ex.com.json'))).toBe(false);
  });

  it('ignores a relative XDG_STATE_HOME and refuses a state directory inside the git worktree of the working directory', () => {
    const profile = join(root, 'profiles', 'ff-state-home');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const stateHome = join(root, 'home-state');
    const runCli = (cwd: string, cliEnv: Record<string, string>) => spawnSync(process.execPath, [SCRIPT, '--browser', 'firefox', '--profile', profile, '--domain', 'ex.com'], {
      cwd,
      env: cliEnv,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const workdir = join(root, 'workdir');
    mkdirSync(workdir, { recursive: true });
    const relative = runCli(workdir, { HOME: stateHome, OMC_COOKIE_EXPORT: '1', XDG_STATE_HOME: '.state' });
    expect(relative.status, relative.stderr).toBe(0);
    expect(existsSync(join(stateHome, '.local', 'state', 'omc', 'cookies', 'ex.com.json'))).toBe(true);
    expect(existsSync(join(workdir, '.state'))).toBe(false);

    const repo = join(root, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const inside = runCli(repo, { HOME: stateHome, OMC_COOKIE_EXPORT: '1', XDG_STATE_HOME: join(repo, 'state') });
    expect(inside.status, inside.stderr).toBe(3);
    expect(inside.stderr).toContain('inside_repository');
    expect(existsSync(join(repo, 'state'))).toBe(false);
  });

  it('refuses a state directory reached through a link into the git worktree of the working directory', () => {
    const profile = join(root, 'profiles', 'ff-state-link');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const repo = join(root, 'repo-link');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const stateLink = join(root, 'state-link');
    symlinkSync(repo, stateLink, 'dir');
    const result = spawnSync(process.execPath, [SCRIPT, '--browser', 'firefox', '--profile', profile, '--domain', 'ex.com'], {
      cwd: repo,
      env: { HOME: join(root, 'home-state-link'), OMC_COOKIE_EXPORT: '1', XDG_STATE_HOME: stateLink },
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(3);
    expect(result.stderr).toContain('inside_repository');
    expect(existsSync(join(repo, 'omc'))).toBe(false);
  });

  it('exports only the default container and unpartitioned cookies of Firefox', () => {
    const profile = join(root, 'profiles', 'ff-containers');
    makeFirefoxProfile(profile, [
      { host: '.ex.com', name: 'sid', value: 'plain' },
      { host: '.ex.com', name: 'sid', value: 'container', originAttributes: '^userContextId=2' },
      { host: '.ex.com', name: 'sid', value: 'partitioned', originAttributes: '^partitionKey=%28https%2Cother.example%29' },
    ]);
    expect(readCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env }).map((cookie) => cookie.value)).toEqual(['plain']);
  });

  it('exports only unpartitioned Chromium cookies when the table has top_frame_site_key', () => {
    const profile = join(root, 'profiles', 'cr-partitioned');
    makeChromiumProfile(profile, [
      { host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('plain'), V10_KEY) },
      { host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('partitioned'), V10_KEY), topFrameSite: 'https://other.example' },
    ]);
    const cookies = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' });
    expect(cookies.map((cookie) => cookie.value)).toEqual(['plain']);
  });

  it('keeps the partitioned cookies whose top-level site is the domain, and drops a partitioned copy of a plain cookie', () => {
    const profile = join(root, 'profiles', 'cr-first-party');
    makeChromiumProfile(profile, [
      { host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('plain'), V10_KEY) },
      { host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('shadowed'), V10_KEY), topFrameSite: 'https://ex.com' },
      { host: '.ex.com', name: 'cf', encrypted: chromiumEncrypt(Buffer.from('clearance'), V10_KEY), topFrameSite: 'https://ex.com' },
      { host: '.ex.com', name: 'cf', encrypted: chromiumEncrypt(Buffer.from('foreign'), V10_KEY), topFrameSite: 'https://other.example' },
    ]);
    const values = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' }).map((cookie) => cookie.value).sort();
    expect(values).toEqual(['clearance', 'plain']);
  });

  it('keeps a partitioned cookie of a parent site when the domain is a subdomain of it', () => {
    const profile = join(root, 'profiles', 'cr-subdomain');
    makeChromiumProfile(profile, [
      { host: '.app.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('kept'), V10_KEY), topFrameSite: 'https://ex.com' },
      { host: '.app.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('foreign'), V10_KEY), topFrameSite: 'https://other.example' },
    ]);
    const values = readCookies({ browser: 'chromium', profileDir: profile, domain: 'app.ex.com', env, platform: 'linux' }).map((cookie) => cookie.value);
    expect(values).toEqual(['kept']);
  });

  it('an expired unpartitioned cookie is dropped when a fresh partitioned copy of the same key is exported', () => {
    const profile = join(root, 'profiles', 'cr-expired-plain');
    makeChromiumProfile(profile, [
      { host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('old'), V10_KEY), expiresUtc: 10_000_000 },
      { host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('fresh'), V10_KEY), topFrameSite: 'https://ex.com' },
    ]);
    const values = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' }).map((cookie) => cookie.value).sort();
    expect(values).toEqual(['fresh']);
  });

  it('drops an expired unpartitioned cookie that has no partitioned copy, and keeps the live cookies', () => {
    const profile = join(root, 'profiles', 'cr-expired-only-plain');
    makeChromiumProfile(profile, [
      { host: '.ex.com', name: 'old', encrypted: chromiumEncrypt(Buffer.from('stale'), V10_KEY), expiresUtc: 10_000_000 },
      { host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('live'), V10_KEY) },
    ]);
    const names = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' }).map((cookie) => cookie.name);
    expect(names).toEqual(['sid']);
  });

  it('drops an expired partitioned cookie that has no live unpartitioned counterpart', () => {
    const profile = join(root, 'profiles', 'cr-expired-only-partitioned');
    makeChromiumProfile(profile, [
      { host: '.ex.com', name: 'stale', encrypted: chromiumEncrypt(Buffer.from('stale'), V10_KEY), expiresUtc: 10_000_000, topFrameSite: 'https://ex.com' },
      { host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('live'), V10_KEY) },
    ]);
    const names = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' }).map((cookie) => cookie.name);
    expect(names).toEqual(['sid']);
  });

  it('removes the temporary file when writing the export fails, and leaves no export behind', () => {
    const profile = join(root, 'profiles', 'ff-write-fail');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const failEnv = { HOME: join(root, 'home-write-fail'), OMC_COOKIE_EXPORT: '1' };
    const dir = join(failEnv.HOME, '.local', 'state', 'omc', 'cookies');
    const fs = {
      ...nodeFs,
      writeFileSync: (path: string, data: string, options: { mode: number; flag: string }) => {
        nodeFs.writeFileSync(path, data.slice(0, 10), options);
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      },
    };
    expect(() => exportCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env: failEnv, fs })).toThrow('no space left on device');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(existsSync(join(dir, 'ex.com.json'))).toBe(false);
  });

  it('reads a Chromium database without the top_frame_site_key column, where every cookie is unpartitioned', () => {
    const profile = join(root, 'profiles', 'cr-no-partition-column');
    mkdirSync(profile, { recursive: true });
    const db = new Database(join(profile, 'Cookies'));
    db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)');
    db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?)').run('.ex.com', 'sid', '', chromiumEncrypt(Buffer.from('abc'), V10_KEY), '/', 0, 1, 1, -1);
    db.close();
    expect(readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' })).toEqual([expect.objectContaining({ name: 'sid', value: 'abc' })]);
  });

  it('keeps the Firefox partitioned cookies of the domain, drops containers and foreign partitions, and drops a partitioned copy of a plain cookie', () => {
    const profile = join(root, 'profiles', 'ff-first-party');
    makeFirefoxProfile(profile, [
      { host: '.ex.com', name: 'sid', value: 'plain' },
      { host: '.ex.com', name: 'sid', value: 'shadowed', originAttributes: '^partitionKey=%28https%2Cex.com%29' },
      { host: '.ex.com', name: 'cf', value: 'clearance', originAttributes: '^partitionKey=%28https%2Cex.com%29' },
      { host: '.ex.com', name: 'cf', value: 'foreign', originAttributes: '^partitionKey=%28https%2Cother.example%29' },
      { host: '.ex.com', name: 'cf', value: 'container', originAttributes: '^userContextId=2&partitionKey=%28https%2Cex.com%29' },
    ]);
    const values = readCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env }).map((cookie) => cookie.value).sort();
    expect(values).toEqual(['clearance', 'plain']);
  });

  it('prefers the Network/Cookies database over the older Cookies file of the same profile', () => {
    const profile = join(root, 'profiles', 'cr-network');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'old', encrypted: chromiumEncrypt(Buffer.from('old'), V10_KEY) }]);
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'new', encrypted: chromiumEncrypt(Buffer.from('new'), V10_KEY) }], undefined, join('Network', 'Cookies'));
    const cookies = readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux' });
    expect(cookies.map((cookie) => cookie.name)).toEqual(['new']);
  });

  it('runs from the command line: refusal exits 3, a missing --profile exits 2, an allowed export exits 0', () => {
    const profile = join(root, 'profiles', 'ff-cli');
    makeFirefoxProfile(profile, [{ host: '.ex.com', name: 'sid', value: 'abc' }]);
    const cli = (args: string[], cliEnv: Record<string, string>) => spawnSync(process.execPath, [SCRIPT, ...args], {
      env: cliEnv,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const disabled = cli(['--browser', 'firefox', '--profile', profile, '--domain', 'ex.com'], { HOME: home });
    expect(disabled.status).toBe(3);
    expect(disabled.stderr).toContain('disabled');

    expect(cli(['--browser', 'firefox', '--domain', 'ex.com'], env).status).toBe(2);

    const cliEnv = { HOME: join(root, 'home-cli'), OMC_COOKIE_EXPORT: '1' };
    const exported = join(cliEnv.HOME, '.local', 'state', 'omc', 'cookies', 'ex.com.json');
    const allowed = cli(['--browser', 'firefox', '--profile', profile, '--domain', 'ex.com'], cliEnv);
    expect(allowed.status, allowed.stderr).toBe(0);
    expect(allowed.stdout).toContain(`cookie-export: wrote ${exported} (1 cookies)`);
    expect(existsSync(exported)).toBe(true);
    expect(JSON.parse(readFileSync(exported, 'utf8')).cookies.map((cookie: { name: string }) => cookie.name)).toEqual(['sid']);
  });
});

describe('storage state and executable path in a browser profile', () => {
  const WS = 'ws://127.0.0.1:9222/devtools/browser/x';

  it('passes --isolated, --storage-state and --executable-path to Playwright MCP in that order', async () => {
    const profiles = await loadBrowserProfiles(JSON.stringify({
      browser: { profiles: { acct: { storageState: '/state/cookies/ex.com.json', executablePath: '/usr/bin/chromium' } } },
    }));
    const args = buildPlaywrightArgs({ profile: profiles.get('acct'), wsEndpoint: WS });
    const at = args.indexOf('--isolated');
    expect(at).toBeGreaterThan(-1);
    expect(args.slice(at, at + 5)).toEqual(['--isolated', '--storage-state', '/state/cookies/ex.com.json', '--executable-path', '/usr/bin/chromium']);
  });

  it('adds no storage state or executable path arguments by default, and runs the default profile on the native driver', async () => {
    // With no config the only profile is the managed default that readBrowserProfiles always adds.
    const dir = mkdtempSync(join(tmpdir(), 'omc-cookie-default-'));
    const [profile] = (await readBrowserProfiles(dir, { XDG_CONFIG_HOME: dir })).values();
    expect(profile.driver).toBe('native');
    expect(buildMcpArgs({ profile, wsEndpoint: WS })).toEqual([
      '-y',
      `chrome-devtools-mcp@${CHROME_DEVTOOLS_MCP_VERSION}`,
      '--wsEndpoint',
      WS,
      '--no-usage-statistics',
      '--no-performance-crux',
    ]);
  });

  it('rejects a storageState or executablePath that is not a non-empty string', async () => {
    await expect(loadBrowserProfiles('{"browser":{"profiles":{"acct":{"storageState":3}}}}')).rejects.toThrow(/storageState/);
    await expect(loadBrowserProfiles('{"browser":{"profiles":{"acct":{"executablePath":""}}}}')).rejects.toThrow(/executablePath/);
  });
});
