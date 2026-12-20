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
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import * as nodeFs from 'node:fs';
import { exportCookies, readCookies } from '../../scripts/cookie-export.mjs';
import { buildPlaywrightArgs, loadBrowserProfiles, readBrowserProfiles } from '../../scripts/lib/browser-profiles.mjs';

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

function makeFirefoxProfile(dir: string, rows: Array<{ host: string; name: string; value: string }>): void {
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'cookies.sqlite'));
  db.exec('CREATE TABLE moz_cookies (name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER)');
  const insert = db.prepare('INSERT INTO moz_cookies VALUES (?,?,?,?,?,?,?,?)');
  for (const row of rows) insert.run(row.name, row.value, row.host, '/', 0, 1, 1, 0);
  db.close();
}

function makeChromiumProfile(dir: string, rows: Array<{ host: string; name: string; encrypted: Buffer }>): void {
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'Cookies'));
  db.exec('CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER)');
  const insert = db.prepare('INSERT INTO cookies VALUES (?,?,?,?,?,?,?,?,?)');
  for (const row of rows) insert.run(row.host, row.name, '', row.encrypted, '/', 0, 1, 1, -1);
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
    const file = exportCookies({ browser: 'firefox', profileDir: profile, domain: 'ex.com', env });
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
    expect(commands).toEqual([['secret-tool', 'lookup', 'application', 'chromium']]);
  });

  it('refuses a Chromium v11 cookie when the keyring gives no key', () => {
    const profile = join(root, 'profiles', 'cr-no-keyring');
    makeChromiumProfile(profile, [{ host: '.ex.com', name: 'sid', encrypted: chromiumEncrypt(Buffer.from('abc'), V10_KEY, 'v11') }]);
    const run = () => {
      throw new Error('no secret service');
    };
    expect(refusalCode(() => readCookies({ browser: 'chromium', profileDir: profile, domain: 'ex.com', env, platform: 'linux', run }))).toBe('keyring_unavailable');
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

    const allowed = cli(['--browser', 'firefox', '--profile', profile, '--domain', 'ex.com'], env);
    expect(allowed.status).toBe(0);
    expect(existsSync(join(home, '.local', 'state', 'omc', 'cookies', 'ex.com.json'))).toBe(true);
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

  it('adds no storage state or executable path arguments by default', async () => {
    // With no config the only profile is the managed default that readBrowserProfiles always adds.
    const dir = mkdtempSync(join(tmpdir(), 'omc-cookie-default-'));
    const [profile] = (await readBrowserProfiles(dir, { XDG_CONFIG_HOME: dir })).values();
    const args = buildPlaywrightArgs({ profile, wsEndpoint: WS });
    expect(args).not.toContain('--isolated');
    expect(args).not.toContain('--storage-state');
    expect(args).not.toContain('--executable-path');
  });

  it('rejects a storageState or executablePath that is not a non-empty string', async () => {
    await expect(loadBrowserProfiles('{"browser":{"profiles":{"acct":{"storageState":3}}}}')).rejects.toThrow(/storageState/);
    await expect(loadBrowserProfiles('{"browser":{"profiles":{"acct":{"executablePath":""}}}}')).rejects.toThrow(/executablePath/);
  });
});
