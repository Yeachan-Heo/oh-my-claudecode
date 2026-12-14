#!/usr/bin/env node
/**
 * HUD setup for the plugin install (run by `/oh-my-claudecode:hud setup`).
 *
 * Installs the same files and the same statusLine command as the installer
 * (src/installer/index.ts). The wrapper text is copied from
 * scripts/lib/hud-wrapper-template.txt, the single source of truth.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const isWindows = process.platform === 'win32';
const claudeDir = getClaudeConfigDir();
const hudDir = join(claudeDir, 'hud');
const hudLibDir = join(hudDir, 'lib');
const hudScriptPath = join(hudDir, 'omc-hud.mjs');
const cacheWrapperPath = join(hudDir, 'omc-hud-cache.sh');
const settingsPath = join(claudeDir, 'settings.json');

function normalizePath(value) {
  return value.replace(/\\/g, '/').replace(/\/+$/, '');
}

function quoteShellArg(value) {
  return `"${value.replace(/"/g, '\\"')}"`;
}

// Mirrors buildStatusLineCommand() in src/installer/index.ts. Keep both in sync:
// src/__tests__/hud-setup-script.test.ts compares them.
function buildStatusLineCommand() {
  const hud = normalizePath(hudScriptPath);
  if (isWindows) {
    return `${quoteShellArg(normalizePath(process.execPath))} ${quoteShellArg(hud)}`;
  }
  if (normalizePath(claudeDir) === normalizePath(join(homedir(), '.claude'))) {
    return 'sh ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hud/omc-hud-cache.sh ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hud/omc-hud.mjs';
  }
  return `sh ${quoteShellArg(normalizePath(cacheWrapperPath))} ${quoteShellArg(hud)}`;
}

// Same rule as isOmcStatusLine() in src/installer/index.ts.
function isOmcStatusLine(statusLine) {
  if (!statusLine) return false;
  if (typeof statusLine === 'string') return statusLine.includes('omc-hud');
  if (typeof statusLine === 'object' && typeof statusLine.command === 'string') {
    return statusLine.command.includes('omc-hud');
  }
  return false;
}

mkdirSync(hudLibDir, { recursive: true });
copyFileSync(join(scriptsDir, 'lib', 'config-dir.mjs'), join(hudLibDir, 'config-dir.mjs'));
copyFileSync(join(scriptsDir, 'lib', 'hud-wrapper-template.txt'), hudScriptPath);
if (!isWindows) {
  copyFileSync(join(scriptsDir, 'find-node.sh'), join(hudDir, 'find-node.sh'));
  copyFileSync(join(scriptsDir, 'lib', 'hud-cache-wrapper.sh'), cacheWrapperPath);
  copyFileSync(join(scriptsDir, 'lib', 'config-dir.sh'), join(hudLibDir, 'config-dir.sh'));
  for (const file of [hudScriptPath, cacheWrapperPath, join(hudDir, 'find-node.sh'), join(hudLibDir, 'config-dir.sh')]) {
    chmodSync(file, 0o755);
  }
}
rmSync(join(hudDir, 'omc-hud.js'), { force: true });
console.log(`[OMC] Installed HUD wrapper: ${hudScriptPath}`);

let settings = {};
if (existsSync(settingsPath)) {
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
  } catch (error) {
    console.error(`[OMC] ${settingsPath} is not valid JSON; fix it and run this script again (${error.message})`);
    process.exit(1);
  }
}

if (!settings.statusLine || isOmcStatusLine(settings.statusLine)) {
  const replacing = Boolean(settings.statusLine);
  settings.statusLine = { type: 'command', command: buildStatusLineCommand() };
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  console.log(replacing
    ? '[OMC] Updated HUD statusLine in settings.json'
    : '[OMC] Configured HUD statusLine in settings.json');
} else {
  console.log('[OMC] statusLine is set by another tool; left unchanged. Edit settings.json to use the HUD.');
}
