/**
 * Browser detection for the controlled browser launcher: scripts/lib/browser-detect.mjs and the
 * personal-profile guard in scripts/lib/browser-profiles.mjs.
 *
 * System directories are searched under a temporary tree (fsRoot) and the home directory is
 * temporary too, so the host's /usr/bin, /Applications and ~/.cache are never read.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, win32 } from 'node:path';
import { detectBrowser, findFirefox, findOnPath } from '../../scripts/lib/browser-detect.mjs';
import { personalBrowserDirs, refusePersonalProfile, resolveNpx } from '../../scripts/lib/browser-profiles.mjs';

const ORDER = 'Chrome, Brave, Edge, Chromium, Chrome Canary, Playwright Chromium, Opera';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-browser-detect-'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// A fresh tree per case, so cases never see each other's files.
function sandbox(): string {
  return mkdtempSync(join(root, 'case-'));
}

function touch(path: string, executable = true): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  chmodSync(path, executable ? 0o755 : 0o644);
  return path;
}

describe('findFirefox', () => {
  it('finds firefox on PATH on Linux, and Firefox.app in /Applications on macOS', () => {
    const bin = sandbox();
    const onPath = touch(join(bin, 'firefox'));
    expect(findFirefox({ env: { PATH: bin }, platform: 'linux', fsRoot: sandbox(), home: join(bin, 'home') })).toBe(onPath);

    const fsRoot = sandbox();
    const app = touch(join(fsRoot, 'Applications', 'Firefox.app', 'Contents', 'MacOS', 'firefox'));
    expect(findFirefox({ env: {}, platform: 'darwin', fsRoot, home: join(fsRoot, 'home') })).toBe(app);
  });

  it('finds Mozilla Firefox under Program Files on Windows', () => {
    const fsRoot = sandbox();
    const exe = touch(join(fsRoot, win32.join('C:\\Program Files', 'Mozilla Firefox', 'firefox.exe')));
    expect(findFirefox({ env: { ProgramFiles: 'C:\\Program Files' }, platform: 'win32', fsRoot, home: join(fsRoot, 'home') })).toBe(exe);
  });

  it('gives an absolute path for a relative executablePath and for a relative PATH entry', () => {
    const fsRoot = sandbox();
    const exe = touch(join(fsRoot, 'bin', 'firefox'));
    const fromHere = relative(process.cwd(), exe);
    expect(findFirefox({ executablePath: fromHere, env: {}, platform: 'linux', fsRoot, home: join(fsRoot, 'home') })).toBe(exe);
    expect(findFirefox({ env: { PATH: relative(process.cwd(), dirname(exe)) }, platform: 'linux', fsRoot: sandbox(), home: join(fsRoot, 'home') })).toBe(exe);
  });

  it('checks only the executablePath of a profile that names one', () => {
    const fsRoot = sandbox();
    const exe = touch(join(fsRoot, 'opt', 'firefox'));
    expect(findFirefox({ executablePath: exe, env: {}, platform: 'linux', fsRoot, home: join(fsRoot, 'home') })).toBe(exe);
    expect(findFirefox({ executablePath: join(fsRoot, 'missing'), env: {}, platform: 'linux', fsRoot, home: join(fsRoot, 'home') })).toBeNull();
  });
});

describe('detectBrowser on Linux', () => {
  it('picks a system chromium when it is the only browser', () => {
    const fsRoot = sandbox();
    const bin = touch(join(fsRoot, 'usr', 'bin', 'chromium'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'linux', home: join(fsRoot, 'home') })).toEqual({
      name: 'Chromium',
      path: bin,
    });
  });

  it('prefers Chrome over Brave when both are installed', () => {
    const fsRoot = sandbox();
    const chrome = touch(join(fsRoot, 'usr', 'bin', 'google-chrome'));
    touch(join(fsRoot, 'usr', 'bin', 'brave-browser'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'linux', home: join(fsRoot, 'home') })).toEqual({
      name: 'Chrome',
      path: chrome,
    });
  });

  it('finds Opera under each command name and system path', () => {
    for (const rel of [['usr', 'bin', 'opera'], ['usr', 'bin', 'opera-stable'], ['snap', 'bin', 'opera']]) {
      const fsRoot = sandbox();
      const exe = touch(join(fsRoot, ...rel));
      expect(detectBrowser({ fsRoot, env: {}, platform: 'linux', home: join(fsRoot, 'home') })).toEqual({ name: 'Opera', path: exe });
    }
    const bin = sandbox();
    const onPath = touch(join(bin, 'opera-stable'));
    expect(detectBrowser({ fsRoot: bin, env: { PATH: bin }, platform: 'linux', home: join(bin, 'home') })).toEqual({ name: 'Opera', path: onPath });
  });

  it('searches Opera last, after Chromium, Chrome Canary and the Playwright cache', () => {
    const withChromium = sandbox();
    const chromium = touch(join(withChromium, 'usr', 'bin', 'chromium'));
    touch(join(withChromium, 'usr', 'bin', 'opera'));
    expect(detectBrowser({ fsRoot: withChromium, env: {}, platform: 'linux', home: join(withChromium, 'home') })).toEqual({ name: 'Chromium', path: chromium });

    const withPlaywright = sandbox();
    const home = join(withPlaywright, 'home');
    const playwright = touch(join(home, '.cache', 'ms-playwright', 'chromium-1100', 'chrome-linux', 'chrome'));
    touch(join(withPlaywright, 'usr', 'bin', 'opera'));
    expect(detectBrowser({ fsRoot: withPlaywright, env: {}, platform: 'linux', home })).toEqual({ name: 'Playwright Chromium', path: playwright });

    const withCanary = sandbox();
    const canary = touch(join(withCanary, 'Applications', 'Google Chrome Canary.app', 'Contents', 'MacOS', 'Google Chrome Canary'));
    touch(join(withCanary, 'Applications', 'Opera.app', 'Contents', 'MacOS', 'Opera'));
    expect(detectBrowser({ fsRoot: withCanary, env: {}, platform: 'darwin', home: join(withCanary, 'home') })).toEqual({ name: 'Chrome Canary', path: canary });
  });

  it('uses the Playwright cache under the home directory when no system browser exists', () => {
    const fsRoot = sandbox();
    const home = join(fsRoot, 'home');
    const browser = touch(join(home, '.cache', 'ms-playwright', 'chromium-1100', 'chrome-linux', 'chrome'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'linux', home }).path).toBe(browser);
  });

  it('uses XDG_CACHE_HOME/ms-playwright when XDG_CACHE_HOME is set', () => {
    const fsRoot = sandbox();
    const xdg = join(fsRoot, 'c');
    const browser = touch(join(xdg, 'ms-playwright', 'chromium-1100', 'chrome-linux', 'chrome'));
    expect(detectBrowser({ fsRoot, env: { XDG_CACHE_HOME: xdg }, platform: 'linux', home: join(fsRoot, 'home') }).path)
      .toBe(browser);
  });

  it('uses the chrome-linux64 layout of the Playwright cache', () => {
    const fsRoot = sandbox();
    const home = join(fsRoot, 'home');
    const browser = touch(join(home, '.cache', 'ms-playwright', 'chromium-1248', 'chrome-linux64', 'chrome'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'linux', home }).path).toBe(browser);
  });

  it('rejects a relative PLAYWRIGHT_BROWSERS_PATH instead of searching the project folder', () => {
    const fsRoot = sandbox();
    const env = { PLAYWRIGHT_BROWSERS_PATH: 'rel' };
    expect(() => detectBrowser({ fsRoot, env, platform: 'linux', home: join(fsRoot, 'home') })).toThrow(/must be an absolute path/);
  });

  it('rejects PLAYWRIGHT_BROWSERS_PATH=0 for the same reason', () => {
    const fsRoot = sandbox();
    expect(() => detectBrowser({ fsRoot, env: { PLAYWRIGHT_BROWSERS_PATH: '0' }, platform: 'linux', home: join(fsRoot, 'home') }))
      .toThrow(/must be an absolute path/);
  });

  it('names the browsers in order, Opera last, when nothing is installed', () => {
    const fsRoot = sandbox();
    expect(() => detectBrowser({ fsRoot, env: {}, platform: 'linux', home: join(fsRoot, 'home') })).toThrow(ORDER);
  });

  it('skips a candidate that is not executable', () => {
    const fsRoot = sandbox();
    touch(join(fsRoot, 'usr', 'bin', 'chromium'), false);
    expect(() => detectBrowser({ fsRoot, env: {}, platform: 'linux', home: join(fsRoot, 'home') })).toThrow(ORDER);
  });

  it('takes CHROME_PATH before the list', () => {
    const fsRoot = sandbox();
    touch(join(fsRoot, 'usr', 'bin', 'chromium'));
    const custom = touch(join(fsRoot, 'custom', 'my-browser'));
    expect(detectBrowser({ fsRoot, env: { CHROME_PATH: custom }, platform: 'linux', home: join(fsRoot, 'home') })).toEqual({
      name: 'CHROME_PATH',
      path: custom,
    });
  });

  it('fails on a CHROME_PATH that is not an executable file', () => {
    const fsRoot = sandbox();
    touch(join(fsRoot, 'usr', 'bin', 'chromium'));
    const missing = join(fsRoot, 'absent');
    expect(() => detectBrowser({ fsRoot, env: { CHROME_PATH: missing }, platform: 'linux', home: join(fsRoot, 'home') }))
      .toThrow(/CHROME_PATH is not an executable file/);
  });
});

describe('detectBrowser on macOS', () => {
  it('finds an app bundle in the user Applications folder', () => {
    const fsRoot = sandbox();
    const home = join(fsRoot, 'home');
    const binary = touch(join(home, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'darwin', home })).toEqual({ name: 'Chromium', path: binary });
  });

  it('finds Opera.app in /Applications', () => {
    const fsRoot = sandbox();
    const binary = touch(join(fsRoot, 'Applications', 'Opera.app', 'Contents', 'MacOS', 'Opera'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'darwin', home: join(fsRoot, 'home') })).toEqual({ name: 'Opera', path: binary });
  });
});

describe('findOnPath on Windows', () => {
  it('finds a name without extension by PATHEXT', () => {
    const tools = join(sandbox(), 'tools');
    const exe = touch(join(tools, 'gh.EXE'));
    expect(findOnPath('gh', { PATH: tools, PATHEXT: '.COM;.EXE' }, 'win32')).toBe(exe);
  });

  it('uses the default PATHEXT when the variable is unset', () => {
    const tools = join(sandbox(), 'tools');
    const exe = touch(join(tools, 'git.EXE'));
    expect(findOnPath('git', { PATH: tools }, 'win32')).toBe(exe);
  });

  it('keeps a name that already has a PATHEXT extension, without adding another', () => {
    const tools = join(sandbox(), 'tools');
    const exe = touch(join(tools, 'chrome.exe'));
    expect(findOnPath('chrome.exe', { PATH: tools, PATHEXT: '.COM;.EXE' }, 'win32')).toBe(exe);
  });

  it('does not try the bare name on Windows: a file without an extension is not found', () => {
    const tools = join(sandbox(), 'tools');
    touch(join(tools, 'gh'));
    expect(findOnPath('gh', { PATH: tools, PATHEXT: '.COM;.EXE' }, 'win32')).toBeNull();
  });

  it('reads PATH and PATHEXT under the key case a copy of the environment keeps, such as Path', () => {
    const tools = join(sandbox(), 'tools');
    const exe = touch(join(tools, 'node.EXE'));
    expect(findOnPath('node', { Path: tools, Pathext: '.COM;.EXE' }, 'win32')).toBe(exe);
  });

  it('applies a PATHEXT under any key case, so an extension it leaves out is not tried', () => {
    const tools = join(sandbox(), 'tools');
    touch(join(tools, 'node.BAT'));
    expect(findOnPath('node', { Path: tools, Pathext: '.COM;.EXE' }, 'win32')).toBeNull();
  });

  it('does not read a PATH key of another case on Linux', () => {
    const tools = join(sandbox(), 'tools');
    touch(join(tools, 'node'));
    expect(findOnPath('node', { Path: tools }, 'linux')).toBeNull();
  });

  it('adds no extension on other platforms', () => {
    const tools = join(sandbox(), 'tools');
    touch(join(tools, 'gh.EXE'));
    expect(findOnPath('gh', { PATH: tools, PATHEXT: '.COM;.EXE' }, 'linux')).toBeNull();
  });
});

describe('detectBrowser on Windows', () => {
  it('finds chrome.exe on PATH, splitting PATH with semicolons', () => {
    const fsRoot = sandbox();
    const tools = join(fsRoot, 'tools');
    const exe = touch(join(tools, 'chrome.exe'));
    const env = { PATH: `${join(fsRoot, 'empty')};${tools}` };
    expect(detectBrowser({ fsRoot, env, platform: 'win32', home: join(fsRoot, 'home') })).toEqual({ name: 'Chrome', path: exe });
  });

  it('finds chrome.exe in Program Files', () => {
    const fsRoot = sandbox();
    const exe = touch(join(fsRoot, win32.join('C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe')));
    const env = { ProgramFiles: 'C:\\Program Files' };
    expect(detectBrowser({ fsRoot, env, platform: 'win32', home: join(fsRoot, 'home') })).toEqual({ name: 'Chrome', path: exe });
  });

  it('finds Chromium under LOCALAPPDATA', () => {
    const fsRoot = sandbox();
    const exe = touch(join(fsRoot, win32.join('C:\\Local', 'Chromium', 'Application', 'chrome.exe')));
    const env = { LOCALAPPDATA: 'C:\\Local' };
    expect(detectBrowser({ fsRoot, env, platform: 'win32', home: join(fsRoot, 'home') })).toEqual({ name: 'Chromium', path: exe });
  });

  it('finds opera.exe under LOCALAPPDATA\\Programs, Program Files and Program Files (x86)', () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ LOCALAPPDATA: 'C:\\Local' }, win32.join('C:\\Local', 'Programs', 'Opera', 'opera.exe')],
      [{ ProgramFiles: 'C:\\Program Files' }, win32.join('C:\\Program Files', 'Opera', 'opera.exe')],
      [{ 'ProgramFiles(x86)': 'C:\\Program Files (x86)' }, win32.join('C:\\Program Files (x86)', 'Opera', 'opera.exe')],
    ];
    for (const [env, exePath] of cases) {
      const fsRoot = sandbox();
      const exe = touch(join(fsRoot, exePath));
      expect(detectBrowser({ fsRoot, env, platform: 'win32', home: join(fsRoot, 'home') })).toEqual({ name: 'Opera', path: exe });
    }
  });

  it('does not look for Opera under LOCALAPPDATA outside Programs', () => {
    const fsRoot = sandbox();
    touch(join(fsRoot, win32.join('C:\\Local', 'Opera', 'opera.exe')));
    expect(() => detectBrowser({ fsRoot, env: { LOCALAPPDATA: 'C:\\Local' }, platform: 'win32', home: join(fsRoot, 'home') })).toThrow(/no browser found/);
  });

  it('finds opera.exe on PATH on Windows', () => {
    const fsRoot = sandbox();
    const tools = join(fsRoot, 'tools');
    const exe = touch(join(tools, 'opera.exe'));
    expect(detectBrowser({ fsRoot, env: { PATH: tools }, platform: 'win32', home: join(fsRoot, 'home') })).toEqual({ name: 'Opera', path: exe });
  });
});

describe('detectBrowser on macOS, system folders and PATH', () => {
  it('finds an app bundle in /Applications', () => {
    const fsRoot = sandbox();
    const binary = touch(join(fsRoot, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'));
    expect(detectBrowser({ fsRoot, env: {}, platform: 'darwin', home: join(fsRoot, 'home') })).toEqual({ name: 'Chrome', path: binary });
  });

  it('finds a browser command on PATH', () => {
    const fsRoot = sandbox();
    const bin = join(fsRoot, 'bin');
    const exe = touch(join(bin, 'google-chrome'));
    expect(detectBrowser({ fsRoot, env: { PATH: bin }, platform: 'darwin', home: join(fsRoot, 'home') })).toEqual({ name: 'Chrome', path: exe });
  });
});

describe('Playwright cache outside Linux', () => {
  it('does not read the default cache folder on macOS', () => {
    const fsRoot = sandbox();
    const home = join(fsRoot, 'home');
    touch(join(home, 'Library', 'Caches', 'ms-playwright', 'chromium-1100', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
    touch(join(home, '.cache', 'ms-playwright', 'chromium-1100', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
    expect(() => detectBrowser({ fsRoot, env: {}, platform: 'darwin', home })).toThrow(/no browser found/);
  });

  it('does not read the default cache folder on Windows', () => {
    const fsRoot = sandbox();
    const home = join(fsRoot, 'home');
    touch(join(home, '.cache', 'ms-playwright', 'chromium-1100', 'chrome-win', 'chrome.exe'));
    expect(() => detectBrowser({ fsRoot, env: {}, platform: 'win32', home })).toThrow(/no browser found/);
  });

  it('uses PLAYWRIGHT_BROWSERS_PATH on macOS and Windows', () => {
    const fsRoot = sandbox();
    const browsers = join(fsRoot, 'pw');
    const mac = touch(join(browsers, 'chromium-1100', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
    const env = { PLAYWRIGHT_BROWSERS_PATH: browsers };
    expect(detectBrowser({ fsRoot, env, platform: 'darwin', home: join(fsRoot, 'home') }).path).toBe(mac);
    const win = touch(join(browsers, 'chromium-1100', 'chrome-win', 'chrome.exe'));
    expect(detectBrowser({ fsRoot, env, platform: 'win32', home: join(fsRoot, 'home') }).path).toBe(win);
  });
});

describe('resolveNpx', () => {
  it('finds npx on PATH on Linux', () => {
    const fsRoot = sandbox();
    const npx = touch(join(fsRoot, 'bin', 'npx'));
    expect(resolveNpx({ env: { PATH: join(fsRoot, 'bin') }, platform: 'linux' })).toEqual({ command: npx, prefix: [] });
  });

  it('returns null on Linux when npx is not on PATH', () => {
    const fsRoot = sandbox();
    expect(resolveNpx({ env: { PATH: join(fsRoot, 'bin') }, platform: 'linux' })).toBeNull();
  });

  it('runs npm npx-cli.js under the node of the launcher on Windows', () => {
    const fsRoot = sandbox();
    const execPath = join(fsRoot, 'nodejs', 'node.exe');
    const cli = join(fsRoot, 'nodejs', 'node_modules', 'npm', 'bin', 'npx-cli.js');
    expect(resolveNpx({ env: {}, platform: 'win32', execPath, exists: (path: string) => path === cli }))
      .toEqual({ command: execPath, prefix: [cli] });
  });

  it('returns null on Windows when npx-cli.js is not next to node', () => {
    expect(resolveNpx({ env: {}, platform: 'win32', execPath: join(sandbox(), 'node.exe'), exists: () => false })).toBeNull();
  });
});

describe('personal browser profile guard', () => {
  // The guard resolves symlinks, so each case builds its own home with the directories it needs.
  function homeWith(...dirs: string[]): string {
    const home = join(sandbox(), 'home');
    for (const dir of dirs) mkdirSync(join(home, dir), { recursive: true });
    return home;
  }

  function refuse(name: string, home: string, platform = 'linux'): () => unknown {
    return () => refusePersonalProfile({ mode: 'managed', name }, { home, platform, env: {}, dataDir: join(home, '.omc', 'browser', name) });
  }

  it('refuses a data dir that is a symlink to a personal Chrome profile', () => {
    const home = homeWith(join('.config', 'google-chrome', 'Default'), join('.omc', 'browser'));
    symlinkSync(join(home, '.config', 'google-chrome', 'Default'), join(home, '.omc', 'browser', 'work'));
    expect(refuse('work', home)).toThrow(/refusing personal browser profile/);
  });

  it('refuses a data dir that is a symlink to an Opera profile', () => {
    const home = homeWith(join('.config', 'opera', 'Default'), join('.omc', 'browser'));
    symlinkSync(join(home, '.config', 'opera', 'Default'), join(home, '.omc', 'browser', 'work'));
    expect(refuse('work', home)).toThrow(/refusing personal browser profile/);
  });

  it('refuses a data dir that is a dangling symlink into a personal profile', () => {
    const home = homeWith(join('.config', 'chromium'), join('.omc', 'browser'));
    symlinkSync(join(home, '.config', 'chromium', 'Profile 9'), join(home, '.omc', 'browser', 'work'));
    expect(refuse('work', home)).toThrow(/refusing personal browser profile/);
  });

  it('refuses a data dir that lies behind a symlink in the middle of its path', () => {
    const home = homeWith(join('.config', 'google-chrome', 'Default'), '.omc');
    symlinkSync(join(home, '.config', 'google-chrome'), join(home, '.omc', 'browser'));
    expect(refuse('work', home)).toThrow(/refusing personal browser profile/);
  });

  it('refuses a data dir that contains a personal browser profile', () => {
    const home = homeWith(join('.config', 'chromium', 'Default'), join('.omc', 'browser'));
    symlinkSync(home, join(home, '.omc', 'browser', 'work'));
    expect(refuse('work', home)).toThrow(/refusing personal browser profile/);
  });

  it('accepts a plain data dir and a data dir that does not exist yet', () => {
    const home = homeWith(join('.config', 'google-chrome', 'Default'), join('.omc', 'browser', 'work'));
    expect(refuse('work', home)).not.toThrow();
    expect(refuse('omc', home)).not.toThrow();
  });

  it('compares case-insensitively on macOS only', () => {
    const home = homeWith(join('Library', 'Application Support', 'Google', 'Chrome'), join('.omc', 'browser'));
    symlinkSync(join(home, 'library', 'application support', 'google', 'chrome'), join(home, '.omc', 'browser', 'work'));
    expect(refuse('work', home, 'darwin')).toThrow(/refusing personal browser profile/);
    expect(refuse('work', home, 'linux')).not.toThrow();
  });

  it('refuses a data dir that is a symlink into XDG_CONFIG_HOME/google-chrome', () => {
    const home = homeWith(join('.omc', 'browser'));
    const xdg = join(home, 'xdg');
    mkdirSync(join(xdg, 'google-chrome'), { recursive: true });
    symlinkSync(join(xdg, 'google-chrome'), join(home, '.omc', 'browser', 'work'));
    expect(() => refusePersonalProfile({ mode: 'managed', name: 'work' }, { home, platform: 'linux', env: { XDG_CONFIG_HOME: xdg }, dataDir: join(home, '.omc', 'browser', 'work') }))
      .toThrow(/refusing personal browser profile/);
  });

  it('accepts a data dir that only shares a name prefix with a personal profile', () => {
    const home = homeWith(join('.config', 'google-chrome'), join('.config', 'google-chrome-old'), join('.omc', 'browser'));
    symlinkSync(join(home, '.config', 'google-chrome-old'), join(home, '.omc', 'browser', 'work'));
    expect(refuse('work', home)).not.toThrow();
  });

  it('follows a dangling relative link through a symlinked parent the way the kernel does', () => {
    const home = homeWith(join('.config', 'google-chrome'), join('deep', 'a', 'b', 'c'), '.omc');
    symlinkSync(join(home, 'deep', 'a', 'b', 'c'), join(home, '.omc', 'browser'));
    // Relative to deep/a/b/c this link reaches ~/.config/google-chrome/Missing; read lexically from .omc/browser it would not.
    symlinkSync('../../../../.config/google-chrome/Missing', join(home, 'deep', 'a', 'b', 'c', 'work'));
    expect(refuse('work', home)).toThrow(/refusing personal browser profile/);
  });

  it('includes the XDG_CONFIG_HOME and CHROME_CONFIG_HOME roots, flatpak and snap installs, Beta, Canary and SxS', () => {
    const home = join(tmpdir(), 'omc-guard-home');
    const dirs = personalBrowserDirs({ home, env: { XDG_CONFIG_HOME: '/xdg', CHROME_CONFIG_HOME: '/cc' } });
    expect(dirs).toEqual(expect.arrayContaining([
      join('/xdg', 'google-chrome'),
      join('/xdg', 'microsoft-edge-beta'),
      '/cc',
      join(home, '.var', 'app', 'com.google.Chrome', 'config', 'google-chrome'),
      join(home, '.var', 'app', 'com.brave.Browser', 'config', 'BraveSoftware'),
      join(home, 'snap', 'brave', 'current', '.config', 'BraveSoftware'),
      join(home, 'Library', 'Application Support', 'Google', 'Chrome Canary'),
      win32.join(home, 'AppData', 'Local', 'Google', 'Chrome SxS', 'User Data'),
    ]));
  });

  it('lists the Opera profile folders on each platform, with APPDATA and LOCALAPPDATA set', () => {
    const home = join(tmpdir(), 'omc-guard-home');
    const env = { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', APPDATA: 'C:\\Users\\me\\AppData\\Roaming' };
    const dirs = personalBrowserDirs({ home, env });
    expect(dirs).toEqual(expect.arrayContaining([
      join(home, '.config', 'opera'),
      join(home, '.config', 'opera-beta'),
      join(home, '.config', 'opera-developer'),
      join(home, 'snap', 'opera', 'current', '.config', 'opera'),
      join(home, '.var', 'app', 'com.opera.Opera', 'config', 'opera'),
      join(home, 'Library', 'Application Support', 'com.operasoftware.Opera'),
      join(home, 'Library', 'Application Support', 'com.operasoftware.OperaNext'),
      join(home, 'Library', 'Application Support', 'com.operasoftware.OperaDeveloper'),
      join(home, 'Library', 'Application Support', 'com.operasoftware.OperaGX'),
      win32.join('C:\\Users\\me\\AppData\\Roaming', 'Opera Software'),
      win32.join('C:\\Users\\me\\AppData\\Local', 'Opera Software'),
    ]));
  });

  it('falls back to home/AppData for the Opera folders when the variables are unset', () => {
    const home = join(tmpdir(), 'omc-guard-home');
    const dirs = personalBrowserDirs({ home, env: {} });
    expect(dirs).toEqual(expect.arrayContaining([
      win32.join(home, 'AppData', 'Roaming', 'Opera Software'),
      win32.join(home, 'AppData', 'Local', 'Opera Software'),
    ]));
  });

  it('lists the personal profile folders of Chrome, Chromium, Edge and Brave on each platform', () => {
    const home = join(tmpdir(), 'omc-guard-home');
    const dirs = personalBrowserDirs({ home, env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } });
    expect(dirs).toEqual(expect.arrayContaining([
      join(home, '.config', 'google-chrome'),
      join(home, '.config', 'chromium'),
      join(home, '.config', 'BraveSoftware'),
      join(home, '.config', 'microsoft-edge'),
      join(home, 'Library', 'Application Support', 'Microsoft Edge'),
      win32.join('C:\\Users\\me\\AppData\\Local', 'Microsoft', 'Edge', 'User Data'),
    ]));
  });
});
