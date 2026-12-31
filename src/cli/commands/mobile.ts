/**
 * `omc mobile` - runs the mobile MCP server for device QA: enable, disable, doctor.
 *
 * The server is not copied. Claude Code starts a pinned npm package through npx,
 * and the entry is written by the same functions as `omc mcp add`
 * (src/cli/commands/mcp-registry.ts). Package source: qwen-code
 * packages/mobile-mcp, Apache-2.0.
 */

import { Command, Option } from 'commander';
import chalk from 'chalk';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  claudeMcpConfigHasServer,
  findUnifiedMcpEntryLocations,
  type UnifiedMcpEntryLocation,
  type UnifiedMcpRegistryEntry,
} from '../../installer/mcp-registry.js';
import { commandExists } from '../../tools/lsp/servers.js';
import { defaultIntakeRunner, type IntakeRunner } from './intake.js';
import { hasMcpServer, removeMcpServer, setMcpServer, type McpServerScope } from './mcp-registry.js';

const MOBILE_PACKAGE = '@qwen-code/mobile-mcp';
// The newest version on npm (`npm view @qwen-code/mobile-mcp versions`). A version that is not published makes npx fail to start the server.
const MOBILE_PACKAGE_VERSION = '0.1.5';
const MOBILE_SERVER_NAME = 'mobile';
const COORDINATE_SPACE_ENV = 'MOBILE_MCP_COORDINATE_SPACE';
const ANDROID_TOOLS_URL = 'https://developer.android.com/tools/releases/platform-tools';

export interface MobileEnableOptions {
  scope?: McpServerScope;
  normalized?: boolean;
  force?: boolean;
}

export interface MobileDisableOptions {
  scope?: McpServerScope;
}

export type MobilePlatform = 'android' | 'ios';

export interface MobileDoctorOptions {
  platform?: MobilePlatform;
}

function mobileServerConfig(normalized: boolean): UnifiedMcpRegistryEntry {
  const config: UnifiedMcpRegistryEntry = {
    command: 'npx',
    args: ['-y', `${MOBILE_PACKAGE}@${MOBILE_PACKAGE_VERSION}`],
  };
  if (normalized) {
    config.env = { [COORDINATE_SPACE_ENV]: '1' };
  }
  return config;
}

const LOCATION_LABEL: Record<UnifiedMcpEntryLocation['target'], string> = {
  registry: 'OMC MCP registry',
  claude: 'Claude Code config',
  codex: 'manual [mcp_servers.mobile] table in Codex',
};

/**
 * The refusal of an enable over an existing entry. It names every file that holds the entry. --force replaces the registry and
 * Claude entries only, so a manual Codex table is named as something to remove by hand.
 */
function alreadyConfiguredMessage(scope: McpServerScope, locations: UnifiedMcpEntryLocation[]): string {
  if (scope === 'project') {
    return `${MOBILE_SERVER_NAME} is already configured in the project scope; pass --force to replace it. Nothing was changed.`;
  }
  const lines = [
    `${MOBILE_SERVER_NAME} is already configured in the user scope:`,
    ...locations.map((location) => `  ${location.path} (${LOCATION_LABEL[location.target]})`),
  ];
  if (locations.some((location) => location.target !== 'codex')) {
    lines.push('pass --force to replace it.');
  }
  if (locations.some((location) => location.target === 'codex')) {
    lines.push(`--force does not replace a manual [mcp_servers.${MOBILE_SERVER_NAME}] table in Codex; remove that table by hand.`);
  }
  lines.push('Nothing was changed.');
  return lines.join('\n');
}

/** The adb inside the platform-tools folder of an SDK root, or null when that root has none. */
function sdkRootAdb(sdkRoot: string, host: NodeJS.Platform): string | null {
  const adb = join(sdkRoot, 'platform-tools', host === 'win32' ? 'adb.exe' : 'adb');
  return existsSync(adb) ? adb : null;
}

/** adb in the default SDK folder that the server checks when ANDROID_HOME is unset, or null. */
function defaultSdkAdb(host: NodeJS.Platform): string | null {
  if (host === 'win32' && process.env.LOCALAPPDATA) {
    return sdkRootAdb(join(process.env.LOCALAPPDATA, 'Android', 'Sdk'), host);
  }
  if (host === 'darwin' && process.env.HOME) {
    return sdkRootAdb(join(process.env.HOME, 'Library', 'Android', 'sdk'), host);
  }
  return null;
}

/** The adb the mobile server finds on this host, or null. PATH is returned as the bare name `adb`, which the runner resolves. */
function findAdb(host: NodeJS.Platform): string | null {
  const androidHome = process.env.ANDROID_HOME;
  if (androidHome) return sdkRootAdb(androidHome, host);
  return defaultSdkAdb(host) ?? (commandExists('adb') ? 'adb' : null);
}

/**
 * Why enable cannot run on this host, or null when the mobile server can find a tool. The order follows getAdbPath in the
 * server (lib/android.js): $ANDROID_HOME alone when it is set, since the server never falls back to PATH then; otherwise the
 * default SDK folder (%LOCALAPPDATA% on Windows, ~/Library on macOS); otherwise PATH. The server does not read
 * $ANDROID_SDK_ROOT. On macOS, xcrun on PATH is enough for the simulators.
 */
function missingToolReason(host: NodeJS.Platform): string | null {
  const androidHome = process.env.ANDROID_HOME;
  if (findAdb(host) !== null) return null;
  if (host === 'darwin' && commandExists('xcrun')) return null;

  if (androidHome) {
    return `ANDROID_HOME is set to ${androidHome}, but it has no platform-tools/adb, and the mobile server uses ANDROID_HOME instead of PATH. Point ANDROID_HOME at an SDK with platform-tools, or unset it and put adb on PATH.`;
  }
  const sdkRootPath = process.env.ANDROID_SDK_ROOT ? sdkRootAdb(process.env.ANDROID_SDK_ROOT, host) : null;
  if (sdkRootPath) {
    return `adb was found only at ${sdkRootPath}. The mobile server does not read ANDROID_SDK_ROOT, so put ${dirname(sdkRootPath)} on PATH.`;
  }
  const install = `Install Android SDK Platform Tools (${ANDROID_TOOLS_URL}) and put its folder on PATH.`;
  return host === 'darwin'
    ? `Neither adb nor xcrun was found on PATH. For Android, ${install} For iOS simulators, install Xcode and its command line tools.`
    : `adb was not found on PATH. ${install}`;
}

/** Exit 0 from the runner means the tool answers on this host. */
function toolAnswers(runner: IntakeRunner, cmd: string, args: string[]): boolean {
  return runner(cmd, args, { cwd: process.cwd() }).status === 0;
}

/**
 * Checks the host tools for one platform. A missing required tool exits 1, and so does a pinned package that npm cannot
 * resolve, because npx then cannot start the server. go-ios is needed only for real iOS devices.
 */
export function runMobileDoctor(
  options: MobileDoctorOptions,
  runner: IntakeRunner = defaultIntakeRunner,
  host: NodeJS.Platform = process.platform,
): number {
  const platform = options.platform ?? 'android';
  if (platform === 'ios' && host !== 'darwin') {
    console.error(chalk.red('Error: iOS checks need macOS with Xcode; nothing was checked.'));
    return 1;
  }

  // adb is found as enable finds it (findAdb). Without one it is missing: the doctor does not fall back to PATH when the server would not.
  const required: Array<{ label: string; cmd: string | null; args: string[] }> = platform === 'android'
    ? [{ label: 'adb', cmd: findAdb(host), args: ['version'] }]
    : [{ label: 'xcrun simctl', cmd: 'xcrun', args: ['simctl', 'help'] }];
  let missingRequired = false;
  for (const { label, cmd, args } of required) {
    const ok = cmd !== null && toolAnswers(runner, cmd, args);
    console.log(`${label}: ${ok ? 'ok' : 'missing'}`);
    missingRequired ||= !ok;
  }
  if (platform === 'ios') {
    const goIosOk = toolAnswers(runner, 'ios', ['--help']);
    console.log(`ios: ${goIosOk ? 'ok' : 'not found (only needed for real iOS devices)'}`);
  }

  const pinned = `${MOBILE_PACKAGE}@${MOBILE_PACKAGE_VERSION}`;
  // npm on Windows is npm.cmd, which only a shell runs, so the check goes through cmd.exe as the other npm calls do.
  const resolves = host === 'win32'
    ? toolAnswers(runner, process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', `npm view ${pinned} version`])
    : toolAnswers(runner, 'npm', ['view', pinned, 'version']);
  if (!resolves) {
    console.log(`warning: npm cannot resolve ${pinned}; npx cannot start the mobile server.`);
  }
  return missingRequired || !resolves ? 1 : 0;
}

function printFailure(error: unknown): number {
  console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
  return 1;
}

/**
 * Adds the server to the scope; an existing entry is replaced only with --force. Refuses, and writes nothing, when the host
 * lacks the tool the server needs. Returns the exit code.
 */
export async function runMobileEnable(options: MobileEnableOptions, host: NodeJS.Platform = process.platform): Promise<number> {
  const scope = options.scope ?? 'project';
  try {
    const missing = missingToolReason(host);
    if (missing) {
      throw new Error(`${missing} Nothing was changed.`);
    }
    // A user-scope entry is looked for in every file the add would touch, as `omc mcp add` does, so an own mobile entry is not replaced silently.
    const locations = scope === 'user' ? findUnifiedMcpEntryLocations(MOBILE_SERVER_NAME) : [];
    const configured = scope === 'user' ? locations.length > 0 : hasMcpServer(scope, MOBILE_SERVER_NAME);
    if (configured && !options.force) {
      throw new Error(alreadyConfiguredMessage(scope, locations));
    }
    // A manual Codex table is kept, not replaced, so only the registry and the Claude config make this a replacement.
    const replaces = scope === 'user' ? locations.some((location) => location.target !== 'codex') : configured;
    console.log(await setMcpServer(scope, MOBILE_SERVER_NAME, mobileServerConfig(options.normalized ?? false), replaces));
    if (scope === 'project') {
      console.log('Claude Code asks you to approve project servers from .mcp.json the first time it starts them.');
    }
    return 0;
  } catch (error) {
    return printFailure(error);
  }
}

/** Removes only the mobile entry from the scope; nothing to remove is not an error. Returns the exit code. */
export async function runMobileDisable(options: MobileDisableOptions): Promise<number> {
  const scope = options.scope ?? 'project';
  try {
    // The registry can lose the entry while the Claude config still holds it: an earlier disable that could not sync a corrupt
    // Claude config removed it from the registry only. The removal below syncs again and removes that entry too.
    const claudeHasEntry = scope === 'user' && claudeMcpConfigHasServer(MOBILE_SERVER_NAME);
    if (!claudeHasEntry && !hasMcpServer(scope, MOBILE_SERVER_NAME)) {
      console.log(`${MOBILE_SERVER_NAME} is not configured in the ${scope} scope; nothing to remove.`);
      return 0;
    }
    console.log(await removeMcpServer(scope, MOBILE_SERVER_NAME));
    return 0;
  } catch (error) {
    return printFailure(error);
  }
}

export function mobileCommand(): Command {
  const mobile = new Command('mobile').description('Device QA through the mobile MCP server (Android, iOS simulators)');

  mobile
    .command('enable')
    .description(`Add the mobile MCP server (${MOBILE_PACKAGE}@${MOBILE_PACKAGE_VERSION}, started with npx)`)
    .addOption(new Option('--scope <scope>', 'project: this project (.mcp.json, default); user: OMC MCP registry, synced to Claude and Codex').choices(['project', 'user']).default('project'))
    .option('--normalized', 'Use 0-1000 relative coordinates instead of device pixels')
    .option('--force', 'Replace an existing mobile entry in this scope')
    .action(async (options: MobileEnableOptions) => {
      process.exitCode = await runMobileEnable(options);
    });

  mobile
    .command('doctor')
    .description('Check the host tools for a platform: adb for Android, xcrun simctl (and go-ios) for iOS on macOS')
    .addOption(new Option('--platform <platform>', 'Platform to check').choices(['android', 'ios']).default('android'))
    .action((options: MobileDoctorOptions) => {
      process.exitCode = runMobileDoctor(options);
    });

  mobile
    .command('disable')
    .description('Remove the mobile MCP server from the scope')
    .addOption(new Option('--scope <scope>', 'project: this project (default); user: OMC MCP registry').choices(['project', 'user']).default('project'))
    .action(async (options: MobileDisableOptions) => {
      process.exitCode = await runMobileDisable(options);
    });

  return mobile;
}
