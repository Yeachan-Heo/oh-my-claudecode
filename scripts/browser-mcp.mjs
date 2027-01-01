#!/usr/bin/env node
/* global process, console, Buffer */
/**
 * Controlled browser for OMC: a Chrome or a Firefox that this launcher starts or attaches to, driven by the browser maker's MCP
 * server (driver "native": chrome-devtools-mcp, @mozilla/firefox-mcp) or by Playwright MCP (driver "playwright").
 *
 *   run [--profile <name>]           serve MCP over stdio (the command `enable` registers)
 *   enable | disable                 add or remove the user-scope MCP server "omc-browser" (claude CLI)
 *   doctor [--deep] [--profile <n>]  check the browser, npx, the endpoint and the profile directory
 *
 * The profile is --profile, else OMC_BROWSER_PROFILE, else "omc". Profiles are declared under browser.profiles in
 * the user config (claude-omc/config.jsonc) or in .claude/omc.jsonc, which may add managed profiles only (see
 * scripts/lib/browser-profiles.mjs).
 */
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import {
  buildMcpArgs,
  DEFAULT_PROFILE_NAME,
  profileWarnings,
  readBrowserProfiles,
  redactUrl,
  refusePersonalProfile,
  resolveNpx,
  selectProfile,
  browserDataDir,
  PLAYWRIGHT_MCP_VERSION,
} from './lib/browser-profiles.mjs';
import { findFirefox, findPlaywrightFirefox, isSnapFirefox, profileExecutable, snapFirefoxAdvice } from './lib/browser-detect.mjs';
import { openFirefoxHubSession } from './lib/firefox-hub-client.mjs';
import { openGeckodriverCache } from './lib/geckodriver-cache.mjs';
import { closeTarget, listTargets, openSessionWindow, popupsOf } from './lib/browser-window.mjs';
import { relayStdio } from './lib/browser-relay.mjs';
import { createEffectsLog } from './lib/browser-effects.mjs';
import { createSnapshotMemory } from './lib/browser-snapshot-delta.mjs';
import { startDialogGuard } from './lib/browser-dialog-guard.mjs';
import { loadBrowserPackage } from './lib/browser-packages.mjs';
import {
  acquireBrowser,
  managedState,
  releaseBrowser,
  resolveAttachEndpoint,
  unverifiedChromeAdvice,
} from './lib/browser-session.mjs';

hardenWindowsExeSearch();

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SERVER_NAME = 'omc-browser';
// The dialog guard uses the global WebSocket, which Node.js 22 has and Node.js 20 and 21 lack. A plugin install has no npm
// package to stand in for it, so the launcher refuses older Node.js rather than running without the guard.
export const MIN_NODE_MAJOR = 22;

/** The reason this launcher cannot run on `nodeVersion`, or null when it can. */
export function nodeProblem(nodeVersion = process.versions.node) {
  if (Number.parseInt(nodeVersion, 10) >= MIN_NODE_MAJOR) return null;
  return `Node.js ${MIN_NODE_MAJOR} or newer is required (this is Node.js ${nodeVersion}): the dialog guard needs the WebSocket of Node.js ${MIN_NODE_MAJOR}`;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = { command, profile: undefined, deep: false };
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (arg === '--profile') {
      if (rest[index + 1] === undefined) throw new Error('--profile needs a name');
      options.profile = rest[++index];
    } else if (arg === '--deep') {
      options.deep = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function chooseProfile(options, env, cwd) {
  const name = options.profile ?? env.OMC_BROWSER_PROFILE ?? DEFAULT_PROFILE_NAME;
  return selectProfile(await readBrowserProfiles(cwd, env), name);
}

function signalExitCode(signal) {
  return signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1;
}

// The MCP server runs with the launcher's environment. chrome-devtools-mcp is told not to check for updates when it starts.
function serverEnv(profile, env) {
  if (profile.driver !== 'native' || profile.browser === 'firefox') return env;
  return { ...env, CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1' };
}

// Only Chrome with the native driver gets a window per session. A playwright session keeps the tabs it already had.
function opensWindow(profile) {
  return profile.driver === 'native' && profile.browser === 'chrome';
}

// The snapshot memory of the relay (browser-snapshot-delta.mjs) is on only with OMC_BROWSER_SNAPSHOT_DELTA=1. It reads the snapshot
// format of the native Chrome server, the one this launcher pins (CHROME_DEVTOOLS_MCP_VERSION), and no other server.
function snapshotMemoryFor(env) {
  return env.OMC_BROWSER_SNAPSHOT_DELTA === '1' ? createSnapshotMemory() : null;
}

// The window a session opened, with the endpoint it was opened on and the pages the session opens in it (tabs, filled by the
// relay). A window that cannot be opened is reported. With the page guard the session goes on with targetId null: the relay opens one
// at the next new_page, and until then the pages it checks are found through the targets of the browser. Without the guard the
// session goes on with no window (null), as it always did.
async function openWindow(wsUrl, guardPages = false) {
  try {
    return { wsUrl, targetId: await openSessionWindow(wsUrl), tabs: [] };
  } catch (error) {
    console.error(`omc-browser: cannot open a window for this session: ${redactUrl(error.message)}`);
    return guardPages ? { wsUrl, targetId: null, tabs: [] } : null;
  }
}

// Closes the pages the session opened, then its window. In a browser the skill started (`withPopups`), the popups of the session's
// pages are closed with the session too: a page opened from one of them (a window.open, a target=_blank link, or a Ctrl+click on a
// link) has that page as its opener, and popupsOf finds it by the opener chain. A link the user clicks on a session page is closed
// with the session in this case. In an attached browser (the user's own), the popups are left open: the user may be working in them.
// Each target is closed on its own, so a failure is reported and the rest are still closed. Nothing else is closed: a page with no
// opener in the session's chain is not the session's.
async function closeWindow(sessionWindow, { withPopups }) {
  if (sessionWindow === null) return;
  if (withPopups) {
    try {
      const roots = [sessionWindow.targetId, ...sessionWindow.tabs].filter((targetId) => targetId !== null);
      const popups = popupsOf(await listTargets(sessionWindow.wsUrl), roots);
      for (const targetId of popups) if (!sessionWindow.tabs.includes(targetId)) sessionWindow.tabs.push(targetId);
    } catch (error) {
      console.error(`omc-browser: cannot look for the popups of this session: ${redactUrl(error.message)}`);
    }
  }
  for (const targetId of sessionWindow.tabs) {
    try {
      await closeTarget(sessionWindow.wsUrl, targetId);
    } catch (error) {
      console.error(`omc-browser: cannot close a page of this session: ${redactUrl(error.message)}`);
    }
  }
  if (sessionWindow.targetId === null) return;
  try {
    await closeTarget(sessionWindow.wsUrl, sessionWindow.targetId);
  } catch (error) {
    console.error(`omc-browser: cannot close the window of this session: ${redactUrl(error.message)}`);
  }
}

// The Firefox a native Firefox profile starts, as the server would find it: the executablePath of the profile, else the firefox on
// PATH or in a usual install folder. Null for other profiles, and when none is found.
function nativeFirefoxPath(profile, env) {
  if (profile.browser !== 'firefox' || profile.driver !== 'native') return null;
  return findFirefox({ executablePath: profile.executablePath, env });
}

async function runSession({ profile, env }) {
  // Resolve npx before a browser is started, so a missing npx starts nothing that then has to be released.
  const npx = resolveNpx({ env });
  if (npx === null) {
    console.error('omc-browser: npx not found; install Node.js with npm (on Windows, npm\'s npx-cli.js must sit next to node.exe)');
    return 1;
  }
  // Refused before a browser is started: the Snap Firefox cannot read the profile dir.
  const firefoxPath = nativeFirefoxPath(profile, env);
  if (firefoxPath !== null && isSnapFirefox(firefoxPath)) {
    console.error(`omc-browser: ${snapFirefoxAdvice(firefoxPath)}`);
    return 1;
  }
  const ownerPid = process.ppid;
  let acquired = false;
  let guard = null;
  let child = null;
  let requestedSignal = null;
  let firefoxHub = null;
  let geckodriverCache = null;
  let sessionWindow = null;
  let relay = null;
  const controller = new AbortController();
  const onSignal = (signal) => {
    if (requestedSignal !== null) return;
    requestedSignal = signal;
    if (child !== null) {
      child.kill(signal);
      child.stdin?.end();
    } else {
      controller.abort();
    }
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try {
    // A Firefox profile has no Chrome to acquire and no DevTools endpoint for the dialog guard: its MCP server starts Firefox.
    let wsEndpoint;
    // The effects of an action are logged on the dialog guard's events, so the log exists only with a guard (a native Chrome session).
    const effects = env.OMC_BROWSER_EFFECTS === '1' && opensWindow(profile)
      ? createEffectsLog({ listTargets: () => listTargets(wsEndpoint) })
      : null;
    if (profile.browser !== 'firefox') {
      ({ wsEndpoint } = await acquireBrowser({ profile, ownerPid, env }));
      acquired = true;
      if (requestedSignal !== null) return signalExitCode(requestedSignal);

      guard = await startDialogGuard({
        wsUrl: wsEndpoint,
        policy: profile.dialogPolicy,
        signal: controller.signal,
        onFailure: (error) => console.error(`omc-browser: dialog guard stopped: ${redactUrl(error.message)}`),
        onEvent: effects?.onEvent,
      }).catch((error) => {
        if (requestedSignal === null) {
          console.error(`omc-browser: dialog guard unavailable: ${redactUrl(error.message)}`);
        }
        return null;
      });
      if (effects !== null && guard !== null) effects.connect(guard.send);
    }
    if (requestedSignal !== null) return signalExitCode(requestedSignal);

    const guardPages = env.OMC_BROWSER_PAGE_GUARD === '1';
    if (opensWindow(profile)) {
      sessionWindow = await openWindow(wsEndpoint, guardPages);
      if (requestedSignal !== null) return signalExitCode(requestedSignal);
    }

    // A native Firefox session talks to the Firefox hub that serves the profile: the hub gives it a Marionette port of its own.
    // Each session has its own geckodriver cache folder, so two sessions do not download the program into one folder at once.
    let marionettePort;
    let childEnv = serverEnv(profile, env);
    if (profile.browser === 'firefox' && profile.driver === 'native') {
      try {
        firefoxHub = await openFirefoxHubSession({ profile, env, firefoxPath, signal: controller.signal });
      } catch (error) {
        // A signal that ended the wait for the hub exits as it does everywhere else: the error of the aborted wait is not shown.
        if (requestedSignal !== null) return signalExitCode(requestedSignal);
        throw error;
      }
      marionettePort = firefoxHub.marionettePort;
      geckodriverCache = openGeckodriverCache();
      childEnv = { ...childEnv, ...geckodriverCache.env };
      if (requestedSignal !== null) return signalExitCode(requestedSignal);
    }

    // A native Chrome server talks to the client through this launcher, which relays the messages (browser-relay.mjs).
    const relayed = opensWindow(profile);
    child = spawn(npx.command, [...npx.prefix, ...buildMcpArgs({ profile, wsEndpoint, marionettePort })], {
      stdio: relayed ? ['pipe', 'pipe', 'inherit'] : 'inherit',
      env: childEnv,
    });
    if (relayed) {
      relay = relayStdio({
        server: child,
        input: process.stdin,
        output: process.stdout,
        sessionWindow,
        snapshots: snapshotMemoryFor(env),
        guardPages,
        effects: guard === null ? null : effects,
      });
    }
    const code = await new Promise((resolveExit) => {
      child.on('error', (error) => {
        console.error(`omc-browser: cannot start npx: ${error.message}`);
        resolveExit(1);
      });
      child.on('close', (exitCode, signal) => resolveExit(exitCode ?? (signal ? 1 : 0)));
    });
    // The pages of the last new_page may still be opening: the session is cleaned up after they are recorded.
    await relay?.drained;
    return code;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    await firefoxHub?.close();
    await geckodriverCache?.close();
    const guardClosed = guard ? guard.close() : Promise.resolve();
    try {
      await closeWindow(sessionWindow, { withPopups: profile.mode !== 'attach' });
      if (acquired) reportUnstoppedChrome(await releaseBrowser({ profile, ownerPid }));
    } finally {
      await guardClosed;
    }
  }
}

/**
 * Quotes one argument for cmd.exe. A quote, a percent sign or a line break cannot pass through cmd.exe unchanged, so it is
 * refused. A bang passes unchanged while delayed expansion is off, which is cmd.exe's default, so it is not refused.
 */
function quoteForCmd(arg) {
  if (/[\r\n\0"%]/.test(arg)) throw new Error(`cannot pass ${JSON.stringify(arg)} through cmd.exe`);
  return arg === '' || /[\s&|<>()^]/.test(arg) ? `"${arg}"` : arg;
}

/**
 * The claude CLI as spawnSync runs it. On Windows npm installs claude as claude.cmd, which only a shell starts, so the
 * arguments go into one command line with each argument quoted. Elsewhere claude runs directly.
 */
export function claudeInvocation(args, platform = process.platform) {
  if (platform !== 'win32') return { file: 'claude', args, shell: false };
  return { file: ['claude', ...args.map(quoteForCmd)].join(' '), args: [], shell: true };
}

function runClaude(invocation, options) {
  return spawnSync(invocation.file, invocation.args, { ...options, shell: invocation.shell });
}

// Every `claude mcp remove` names the user scope: without it the CLI removes the name from whichever scope holds it, which
// can be a checked-in or local entry this launcher did not add, and refuses when the name sits in several scopes.
const REMOVE_ARGS = ['mcp', 'remove', '--scope', 'user', SERVER_NAME];

function addArgs(command, args) {
  return ['mcp', 'add', '--scope', 'user', SERVER_NAME, '--', command, ...args];
}

// claude keeps its user-scope servers in .claude.json: in CLAUDE_CONFIG_DIR when it is set, else in the home folder.
function claudeConfigFile(env) {
  return join(env.CLAUDE_CONFIG_DIR?.trim() || homedir(), '.claude.json');
}

// The user-scope entry of omc-browser as claude stores it, or null when there is none. Read from the file, so no claude
// program starts. The file text is never put in an error: a JSON parse error quotes part of it.
function readUserEntry(env) {
  let text;
  try {
    text = readFileSync(claudeConfigFile(env), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`cannot read the claude config file (${error.code ?? 'unknown error'})`);
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new Error('the claude config file is not valid JSON');
  }
  return config?.mcpServers?.[SERVER_NAME] ?? null;
}

// The command and args of an entry that enable can write back word for word. An entry with environment variables, a remote
// transport or a value that is not a string is refused: writing it back would drop or change part of it. Nothing is removed.
function restorableEntry(entry) {
  const refuse = (why) => new Error(`cannot replace the registered entry: it ${why}; remove it with: claude ${REMOVE_ARGS.join(' ')}`);
  if ((entry.type ?? 'stdio') !== 'stdio' || entry.url !== undefined) throw refuse('uses a transport other than stdio');
  const variables = entry.env ?? {};
  if (typeof variables !== 'object' || Array.isArray(variables) || Object.keys(variables).length > 0) {
    throw refuse('sets environment variables');
  }
  const args = entry.args ?? [];
  if (typeof entry.command !== 'string' || entry.command === '' || !Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw refuse('has a command or arguments that are not strings');
  }
  return { command: entry.command, args };
}

// The profile an entry runs with: the value after --profile in its args.
function profileOf(args) {
  const index = args.indexOf('--profile');
  return index === -1 ? undefined : args[index + 1];
}

// One word of the repair command: a plain word stays as it is, any other word is quoted for the platform.
function shellWord(word, platform) {
  if (/^[\w@+=:,./-]+$/.test(word)) return word;
  return platform === 'win32' ? `"${word}"` : `'${word.replaceAll("'", "'\\''")}'`;
}

// Replaces the user-scope entry of omc-browser. Without --profile the saved profile is kept. When the add fails, the earlier
// entry is added back with its own command and args. When that fails too, the message gives the command that restores it.
function enableServer(env, requested, platform) {
  const entry = readUserEntry(env);
  const previous = entry === null ? null : restorableEntry(entry);
  const profile = requested ?? (previous === null ? undefined : profileOf(previous.args));
  // The registered command carries the profile, so every session the server starts uses the profile named at enable.
  const runArgs = profile === undefined ? ['run'] : ['run', '--profile', profile];
  // Built before anything is removed: a refused argument stops the enable with the earlier entry still registered.
  const add = claudeInvocation(addArgs('node', [SCRIPT_PATH, ...runArgs]), platform);
  const restore = previous === null ? null : claudeInvocation(addArgs(previous.command, previous.args), platform);
  if (previous !== null) {
    // `claude mcp add` refuses a name that is already registered, and a plugin update changes SCRIPT_PATH, so the earlier
    // entry is removed first. It stays registered when the removal fails, and nothing else has changed then.
    const removed = runClaude(claudeInvocation(REMOVE_ARGS, platform), { stdio: 'ignore', env });
    if (removed.error) throw new Error(`cannot run claude: ${removed.error.message}`);
    if (removed.status !== 0) throw new Error(`cannot remove the registered entry, nothing was changed; remove it with: claude ${REMOVE_ARGS.join(' ')}`);
  }
  const added = runClaude(add, { stdio: 'inherit', env });
  if (!added.error && added.status === 0) return 0;
  if (previous === null) {
    if (added.error) throw new Error(`cannot run claude: ${added.error.message}`);
    return added.status ?? 1;
  }
  const restored = runClaude(restore, { stdio: 'inherit', env });
  if (!restored.error && restored.status === 0) {
    console.error('omc-browser: enable failed; the previous entry is registered again');
    return added.status ?? 1;
  }
  const repair = ['claude', ...addArgs(previous.command, previous.args)].map((word) => shellWord(word, platform)).join(' ');
  console.error(`omc-browser: enable failed and the previous entry could not be restored. Restore it with: ${repair}`);
  return 1;
}

function unregisterServer(env, platform) {
  return runClaude(claudeInvocation(REMOVE_ARGS, platform), { stdio: 'inherit', env });
}

async function deepCheck({ profile, env, out, npx }) {
  const { Client } = await loadBrowserPackage('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await loadBrowserPackage('@modelcontextprotocol/sdk/client/stdio.js');
  const ownerPid = process.pid;
  const firefox = profile.browser === 'firefox';
  const wsEndpoint = firefox ? undefined : (await acquireBrowser({ profile, ownerPid, env })).wsEndpoint;
  const sessionWindow = opensWindow(profile) ? await openWindow(wsEndpoint) : null;
  const native = firefox && profile.driver === 'native';
  const client = new Client({ name: 'omc-browser-doctor', version: '1' });
  let hub = null;
  let cache = null;
  try {
    hub = native ? await openFirefoxHubSession({ profile, env, firefoxPath: nativeFirefoxPath(profile, env) }) : null;
    cache = native ? openGeckodriverCache() : null;
    await client.connect(new StdioClientTransport({
      command: npx.command,
      args: [...npx.prefix, ...buildMcpArgs({ profile, wsEndpoint, marionettePort: hub?.marionettePort })],
      env: { ...serverEnv(profile, env), ...(cache?.env ?? {}) },
      stderr: 'ignore',
    }));
    const { tools } = await client.listTools();
    let total = 0;
    for (const tool of tools) {
      const bytes = Buffer.byteLength(JSON.stringify(tool.inputSchema ?? {}));
      total += bytes;
      out(`  tool ${tool.name}: ${bytes} bytes of input schema`);
    }
    out(`ok tools/list: ${tools.length} tools, ${total} bytes of input schemas`);
  } finally {
    await client.close().catch(() => {});
    await hub?.close();
    await cache?.close();
    await closeWindow(sessionWindow, { withPopups: profile.mode !== 'attach' });
    if (!firefox) reportUnstoppedChrome(await releaseBrowser({ profile, ownerPid }));
  }
}

function lockPresent(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** A Chrome whose start identity cannot be read keeps its record and is not signalled: the operator is told which file to delete. */
function reportUnstoppedChrome(released) {
  if (released.unstoppedPid === undefined) return;
  console.error(
    `omc-browser: Chrome pid ${released.unstoppedPid} was not stopped: its start identity cannot be read; its state file ${released.unstoppedFile} is kept. ` +
      unverifiedChromeAdvice(released.unstoppedPid, released.unstoppedFile),
  );
}

async function doctor({ profile, deep, env, out, problem }) {
  let failed = false;
  const report = (level, name, detail) => {
    out(`${level} ${name}: ${redactUrl(detail)}`);
    if (level === 'fail') failed = true;
  };

  if (problem !== null) report('fail', 'node', problem);
  report('ok', 'driver', profile.driver);

  if (profile.browser === 'firefox' && profile.driver === 'native') {
    const firefox = findFirefox({ executablePath: profile.executablePath, env });
    if (firefox !== null && isSnapFirefox(firefox)) report('fail', 'firefox', snapFirefoxAdvice(firefox));
    else if (firefox !== null) report('ok', 'firefox', firefox);
    else report('warn', 'firefox', 'no Firefox executable found: install Firefox, or set the executablePath of the profile to one');
  } else if (profile.browser === 'firefox') {
    const folder = findPlaywrightFirefox({ env });
    if (folder !== null) report('ok', 'firefox', folder);
    else {
      report('warn', 'firefox', `no firefox-<number> folder in PLAYWRIGHT_BROWSERS_PATH or Playwright's default folder; install it with: npx @playwright/mcp@${PLAYWRIGHT_MCP_VERSION} install-browser firefox`);
    }
  } else if (profile.mode === 'managed') {
    try {
      const chrome = profileExecutable(profile, env);
      report('ok', 'chrome', `${chrome.name} ${chrome.path}`);
    } catch (error) {
      report('fail', 'chrome', error.message);
    }
  } else {
    report('ok', 'chrome', 'not needed: profile attaches to a running browser');
  }

  const npx = resolveNpx({ env });
  if (npx === null) report('fail', 'npx', 'not found (on PATH; on Windows next to node.exe as npx-cli.js)');
  else report('ok', 'npx', [npx.command, ...npx.prefix].join(' '));

  if (profile.mode === 'attach') {
    try {
      const wsEndpoint = await resolveAttachEndpoint(profile.cdpUrl);
      report('ok', 'cdp', wsEndpoint);
    } catch (error) {
      report('fail', 'cdp', error.message);
    }
  } else if (profile.browser !== 'firefox') {
    const state = managedState(profile.name);
    if (state?.running) report('ok', 'cdp', `running on port ${state.port}`);
    else if (state?.unverified) {
      report('warn', 'cdp', `Chrome pid ${state.pid} on port ${state.port} has no readable start identity; the launcher will not signal it. State file ${state.file}. ${unverifiedChromeAdvice(state.pid, state.file)}`);
    } else report('ok', 'cdp', 'started on demand in ports 18800-18899');
    // lstat, not existsSync: a SingletonLock is a symlink to `<host>-<pid>`, and existsSync reads through it to a pid that
    // may be gone. The lock of the managed Chrome that the state file records as running is this launcher's own.
    const dataDir = browserDataDir(profile.name);
    let refusal = null;
    try {
      refusePersonalProfile(profile, { env });
    } catch (error) {
      refusal = error.message;
    }
    if (refusal !== null) report('fail', 'profile', refusal);
    else if (lockPresent(join(dataDir, 'SingletonLock')) && !state?.running) {
      report('warn', 'profile', `${dataDir} has a SingletonLock: a Chrome may be running on it outside this launcher`);
    } else {
      report('ok', 'profile', dataDir);
    }
  }

  for (const warning of profileWarnings({ env, profile })) report('warn', 'display', warning);

  if (deep && !failed) {
    try {
      await deepCheck({ profile, env, out, npx });
    } catch (error) {
      report('fail', 'tools/list', error.message);
    }
  }
  return failed ? 1 : 0;
}

export async function main(argv, {
  env = process.env,
  cwd = process.cwd(),
  out = (line) => console.log(line),
  nodeVersion = process.versions.node,
  platform = process.platform,
} = {}) {
  const options = parseArgs(argv);
  const problem = nodeProblem(nodeVersion);
  // Refused before anything is registered or started. `disable` and `doctor` still run: doctor reports the problem.
  if (problem !== null && (options.command === 'enable' || options.command === 'run')) {
    console.error(`omc-browser: ${problem}`);
    return 1;
  }
  if (options.command === 'enable') return enableServer(env, options.profile, platform);
  if (options.command === 'disable') {
    const result = unregisterServer(env, platform);
    if (result.error) throw new Error(`cannot run claude: ${result.error.message}`);
    return result.status ?? 1;
  }
  if (options.command === 'run') {
    return runSession({ profile: await chooseProfile(options, env, cwd), env });
  }
  if (options.command === 'doctor') {
    return doctor({ profile: await chooseProfile(options, env, cwd), deep: options.deep, env, out, problem });
  }
  throw new Error('usage: browser-mcp.mjs <run|enable|disable|doctor> [--profile <name>] [--deep]');
}

// import.meta.url is the real path of this file, so argv[1] is compared through realpath: a symlinked plugin or script
// directory on the path is still the entry. A process with no script path (node -e importing this file) is not the entry.
function isCliEntry() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === SCRIPT_PATH;
  } catch {
    return false;
  }
}

function exitAfterCleanup(code) {
  process.exitCode = code;
  let pending = 2;
  let finished = false;
  let fallback;
  const finish = () => {
    if (finished) return;
    finished = true;
    if (fallback !== undefined) clearTimeout(fallback);
    process.exit(code);
  };
  const markFlushed = () => {
    pending -= 1;
    if (pending === 0) finish();
  };
  fallback = setTimeout(finish, 500);
  try {
    process.stdout.write('', markFlushed);
  } catch {
    markFlushed();
  }
  try {
    process.stderr.write('', markFlushed);
  } catch {
    markFlushed();
  }
}

if (isCliEntry()) {
  main(process.argv.slice(2)).then(
    (code) => exitAfterCleanup(code),
    (error) => {
      console.error(`omc-browser: ${error.message}`);
      exitAfterCleanup(1);
    },
  );
}
