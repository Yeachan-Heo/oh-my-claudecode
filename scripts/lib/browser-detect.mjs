/* global process */
/**
 * Browser detection for the controlled browser launcher (scripts/browser-mcp.mjs).
 *
 * Only stat and readdir run here; no process is started. `fsRoot` is prefixed to the system
 * directories (/usr/bin, /Applications, ...) so tests can search a temporary tree. Every other
 * path (home, environment values) is used as given.
 */
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, win32 } from 'node:path';

// Order of the search. The error message lists these names in this order.
const BROWSERS = ['Chrome', 'Brave', 'Edge', 'Chromium', 'Chrome Canary'];
// Searched after the Playwright browser folder, so a machine that found a browser before Opera was supported keeps that browser.
const LAST_BROWSERS = ['Opera'];

export function isExecutableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Find an executable on PATH; returns its full path or null. PATH is split with the separator of `platform`. */
export function findOnPath(name, env = process.env, platform = process.platform) {
  const separator = platform === 'win32' ? ';' : ':';
  for (const dir of (env.PATH ?? '').split(separator)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

// Per browser: command names looked up on PATH, and absolute system paths (fsRoot is prefixed).
const LINUX = {
  Chrome: {
    names: ['google-chrome', 'google-chrome-stable'],
    paths: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/snap/bin/google-chrome', '/opt/google/chrome/chrome'],
  },
  Brave: {
    names: ['brave-browser', 'brave-browser-stable'],
    paths: ['/usr/bin/brave-browser', '/snap/bin/brave', '/opt/brave.com/brave/brave-browser'],
  },
  Edge: {
    names: ['microsoft-edge', 'microsoft-edge-stable'],
    paths: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
  },
  Opera: {
    names: ['opera', 'opera-stable'],
    paths: ['/usr/bin/opera', '/usr/bin/opera-stable', '/snap/bin/opera'],
  },
  Chromium: {
    names: ['chromium', 'chromium-browser'],
    paths: [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
      '/usr/lib/chromium/chromium',
      '/usr/lib/chromium-browser/chromium-browser',
    ],
  },
  // Linux packages no Chrome Canary.
  'Chrome Canary': { names: [], paths: [] },
};

// macOS app bundles, looked up in /Applications and in ~/Applications.
const DARWIN_APPS = {
  Chrome: ['Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'],
  Brave: ['Brave Browser.app', 'Contents', 'MacOS', 'Brave Browser'],
  Edge: ['Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'],
  Opera: ['Opera.app', 'Contents', 'MacOS', 'Opera'],
  Chromium: ['Chromium.app', 'Contents', 'MacOS', 'Chromium'],
  'Chrome Canary': ['Google Chrome Canary.app', 'Contents', 'MacOS', 'Google Chrome Canary'],
};

// Windows install folders: environment variable names, then the executable path below them. A root given as
// [variable, folder] sits under that folder of the variable: Opera installs under LOCALAPPDATA\Programs only.
const WINDOWS = {
  Chrome: { roots: ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'], rel: ['Google', 'Chrome', 'Application', 'chrome.exe'] },
  Brave: {
    roots: ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'],
    rel: ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
  },
  Edge: { roots: ['ProgramFiles', 'ProgramFiles(x86)'], rel: ['Microsoft', 'Edge', 'Application', 'msedge.exe'] },
  Opera: {
    roots: [['LOCALAPPDATA', 'Programs'], 'ProgramFiles', 'ProgramFiles(x86)'],
    rel: ['Opera', 'opera.exe'],
  },
  Chromium: { roots: ['LOCALAPPDATA', 'ProgramFiles'], rel: ['Chromium', 'Application', 'chrome.exe'] },
  'Chrome Canary': { roots: ['LOCALAPPDATA'], rel: ['Google', 'Chrome SxS', 'Application', 'chrome.exe'] },
};

// Executable names looked up on PATH on Windows. Chrome Canary has none: its executable is chrome.exe as well.
const WINDOWS_NAMES = {
  Chrome: ['chrome.exe'],
  Brave: ['brave.exe'],
  Edge: ['msedge.exe'],
  Opera: ['opera.exe'],
  Chromium: ['chromium.exe'],
  'Chrome Canary': [],
};

// Executables inside a Playwright browser folder, per platform.
const PLAYWRIGHT_BINARIES = {
  linux: ['chrome-linux64/chrome', 'chrome-linux/chrome'],
  darwin: [
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    'chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium',
  ],
  win32: ['chrome-win/chrome.exe'],
};

/** Candidate paths for one browser, in search order: PATH command names first, then fixed locations. */
function candidatesFor(browser, { platform, fsRoot, home, env }) {
  if (platform === 'linux') {
    const spec = LINUX[browser];
    return {
      names: spec.names,
      paths: spec.paths.map((path) => join(fsRoot, path)),
    };
  }
  if (platform === 'darwin') {
    const parts = DARWIN_APPS[browser];
    return {
      names: LINUX[browser].names,
      paths: [join(fsRoot, '/Applications', ...parts), join(home, 'Applications', ...parts)],
    };
  }
  if (platform === 'win32') {
    const spec = WINDOWS[browser];
    const paths = [];
    for (const root of spec.roots) {
      const [variable, ...folders] = Array.isArray(root) ? root : [root];
      // posix.join keeps the Windows separators of the value, so fsRoot can prefix a Windows path in tests.
      if (env[variable]) paths.push(posix.join(fsRoot, win32.join(env[variable], ...folders, ...spec.rel)));
    }
    return { names: WINDOWS_NAMES[browser], paths };
  }
  return { names: [], paths: [] };
}

/**
 * Playwright browsers, newest revision first. PLAYWRIGHT_BROWSERS_PATH names the folder and must be absolute: a relative
 * value or "0" would search the project folder. Without it the launcher reads Playwright's default folder on Linux only,
 * $XDG_CACHE_HOME/ms-playwright or ~/.cache/ms-playwright. On macOS and Windows the default folder is not searched.
 */
function playwrightBinaries({ platform, home, env }) {
  const configured = env.PLAYWRIGHT_BROWSERS_PATH;
  let dir;
  if (configured) {
    if (!isAbsolute(configured)) throw new Error(`PLAYWRIGHT_BROWSERS_PATH must be an absolute path, got: ${configured}`);
    dir = configured;
  } else if (platform === 'linux') {
    dir = join(env.XDG_CACHE_HOME || join(home, '.cache'), 'ms-playwright');
  } else {
    return [];
  }

  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const revisions = entries
    .map((name) => /^chromium-(\d+)$/.exec(name))
    .filter((match) => match !== null)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  const binaries = PLAYWRIGHT_BINARIES[platform] ?? [];
  return revisions.flatMap((match) => binaries.map((binary) => join(dir, match[0], binary)));
}

/** The first browser of `browsers` found on PATH or in its fixed locations, as { name, path }, or null. */
function findBrowserIn(browsers, context) {
  const { env, platform } = context;
  for (const browser of browsers) {
    const { names, paths } = candidatesFor(browser, context);
    for (const name of names) {
      const found = findOnPath(name, env, platform);
      if (found) return { name: browser, path: found };
    }
    for (const path of paths) {
      if (isExecutableFile(path)) return { name: browser, path };
    }
  }
  return null;
}

/**
 * Find a browser executable: CHROME_PATH first, then the browsers in BROWSERS order, then Playwright's browser folder, then
 * the browsers in LAST_BROWSERS.
 * Returns { name, path }. Throws when none is found, naming the browsers that were checked.
 */
export function detectBrowser({
  fsRoot = '',
  env = process.env,
  platform = process.platform,
  home = homedir(),
} = {}) {
  if (env.CHROME_PATH) {
    if (!isExecutableFile(env.CHROME_PATH)) throw new Error(`CHROME_PATH is not an executable file: ${env.CHROME_PATH}`);
    return { name: 'CHROME_PATH', path: env.CHROME_PATH };
  }
  const context = { platform, fsRoot, home, env };
  const system = findBrowserIn(BROWSERS, context);
  if (system) return system;
  for (const path of playwrightBinaries({ platform, home, env })) {
    if (isExecutableFile(path)) return { name: 'Playwright Chromium', path };
  }
  const last = findBrowserIn(LAST_BROWSERS, context);
  if (last) return last;
  throw new Error(`no browser found (checked: ${[...BROWSERS, 'Playwright Chromium', ...LAST_BROWSERS].join(', ')}); set CHROME_PATH to a browser executable`);
}
