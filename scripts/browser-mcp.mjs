#!/usr/bin/env node
/* global process, console, Buffer */
/**
 * Controlled browser for OMC: Playwright MCP driving a Chrome that this launcher owns or attaches to.
 *
 *   run [--profile <name>]           serve MCP over stdio (the command `enable` registers)
 *   enable | disable                 add or remove the user-scope MCP server "omc-browser" (claude CLI)
 *   doctor [--deep] [--profile <n>]  check Chrome, npx, the endpoint and the profile directory
 *
 * The profile is --profile, else OMC_BROWSER_PROFILE, else "omc". Profiles are declared under
 * browser.profiles in .claude/omc.jsonc (see scripts/lib/browser-profiles.mjs).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';
import {
  buildPlaywrightArgs,
  DEFAULT_PROFILE_NAME,
  findOnPath,
  profileWarnings,
  readBrowserProfiles,
  redactUrl,
  resolveExecutable,
  selectProfile,
  browserDataDir,
} from './lib/browser-profiles.mjs';
import { startDialogGuard } from './lib/browser-dialog-guard.mjs';
import { loadBrowserPackage } from './lib/browser-packages.mjs';
import {
  acquireBrowser,
  managedState,
  releaseBrowser,
  resolveAttachEndpoint,
} from './lib/browser-session.mjs';

hardenWindowsExeSearch();

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SERVER_NAME = 'omc-browser';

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

function chooseProfile(options, env, cwd) {
  const name = options.profile ?? env.OMC_BROWSER_PROFILE ?? DEFAULT_PROFILE_NAME;
  return selectProfile(readBrowserProfiles(cwd), name);
}

async function runSession({ profile, cwd, env }) {
  const omcRoot = await resolveOmcStateRoot(cwd);
  const ownerPid = process.ppid;
  const { wsEndpoint } = await acquireBrowser({ profile, omcRoot, ownerPid, env });

  const guard = await startDialogGuard({
    wsUrl: wsEndpoint,
    policy: profile.dialogPolicy,
    onFailure: (error) => console.error(`omc-browser: dialog guard stopped: ${redactUrl(error.message)}`),
  }).catch((error) => {
    console.error(`omc-browser: dialog guard unavailable: ${redactUrl(error.message)}`);
    return null;
  });

  const child = spawn('npx', buildPlaywrightArgs({ profile, wsEndpoint }), { stdio: 'inherit', env });
  const forward = (signal) => () => child.kill(signal);
  process.on('SIGINT', forward('SIGINT'));
  process.on('SIGTERM', forward('SIGTERM'));
  const code = await new Promise((resolveExit) => {
    child.on('error', (error) => {
      console.error(`omc-browser: cannot start npx: ${error.message}`);
      resolveExit(1);
    });
    child.on('exit', (exitCode, signal) => resolveExit(exitCode ?? (signal ? 1 : 0)));
  });

  if (guard) await guard.close();
  await releaseBrowser({ profile, omcRoot, ownerPid });
  return code;
}

function registerServer(env) {
  return spawnSync('claude', ['mcp', 'add', '--scope', 'user', SERVER_NAME, '--', 'node', SCRIPT_PATH, 'run'], {
    stdio: 'inherit',
    env,
  });
}

function unregisterServer(env) {
  return spawnSync('claude', ['mcp', 'remove', SERVER_NAME], { stdio: 'inherit', env });
}

async function deepCheck({ profile, cwd, env, out }) {
  const { Client } = await loadBrowserPackage('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await loadBrowserPackage('@modelcontextprotocol/sdk/client/stdio.js');
  const omcRoot = await resolveOmcStateRoot(cwd);
  const ownerPid = process.pid;
  const { wsEndpoint } = await acquireBrowser({ profile, omcRoot, ownerPid, env });
  const client = new Client({ name: 'omc-browser-doctor', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: 'npx',
      args: buildPlaywrightArgs({ profile, wsEndpoint }),
      env,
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
    await releaseBrowser({ profile, omcRoot, ownerPid });
  }
}

async function doctor({ profile, deep, cwd, env, out }) {
  let failed = false;
  const report = (level, name, detail) => {
    out(`${level} ${name}: ${redactUrl(detail)}`);
    if (level === 'fail') failed = true;
  };

  if (profile.mode === 'managed') {
    const chrome = resolveExecutable({ env });
    if (chrome) report('ok', 'chrome', chrome);
    else report('fail', 'chrome', 'not found (CHROME_PATH unset; tried google-chrome, chromium, chromium-browser)');
  } else {
    report('ok', 'chrome', 'not needed: profile attaches to a running browser');
  }

  const npx = findOnPath('npx', env);
  if (npx) report('ok', 'npx', npx);
  else report('fail', 'npx', 'not found on PATH');

  if (profile.mode === 'attach') {
    try {
      const wsEndpoint = await resolveAttachEndpoint(profile.cdpUrl);
      report('ok', 'cdp', wsEndpoint);
    } catch (error) {
      report('fail', 'cdp', error.message);
    }
  } else {
    const omcRoot = await resolveOmcStateRoot(cwd);
    const state = managedState(omcRoot, profile.name);
    if (state?.running) report('ok', 'cdp', `running on port ${state.port}`);
    else report('ok', 'cdp', 'started on demand in ports 18800-18899');
    const dataDir = browserDataDir(profile.name);
    if (existsSync(join(dataDir, 'SingletonLock'))) report('warn', 'profile', `${dataDir} is locked by a running Chrome`);
    else report('ok', 'profile', dataDir);
  }

  for (const warning of profileWarnings({ env, profile })) report('warn', 'display', warning);

  if (deep && !failed) {
    try {
      await deepCheck({ profile, cwd, env, out });
    } catch (error) {
      report('fail', 'tools/list', error.message);
    }
  }
  return failed ? 1 : 0;
}

export async function main(argv, { env = process.env, cwd = process.cwd(), out = (line) => console.log(line) } = {}) {
  const options = parseArgs(argv);
  if (options.command === 'enable') {
    const result = registerServer(env);
    if (result.error) throw new Error(`cannot run claude: ${result.error.message}`);
    return result.status ?? 1;
  }
  if (options.command === 'disable') {
    const result = unregisterServer(env);
    if (result.error) throw new Error(`cannot run claude: ${result.error.message}`);
    return result.status ?? 1;
  }
  if (options.command === 'run') {
    return runSession({ profile: chooseProfile(options, env, cwd), cwd, env });
  }
  if (options.command === 'doctor') {
    return doctor({ profile: chooseProfile(options, env, cwd), deep: options.deep, cwd, env, out });
  }
  throw new Error('usage: browser-mcp.mjs <run|enable|disable|doctor> [--profile <name>] [--deep]');
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`omc-browser: ${error.message}`);
      process.exitCode = 1;
    },
  );
}
