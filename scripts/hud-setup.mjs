#!/usr/bin/env node
/**
 * HUD setup for the plugin install (run by `/oh-my-claudecode:hud setup`).
 *
 * Installs the same files and the same statusLine command as the installer
 * (src/installer/index.ts). The wrapper text is copied from
 * scripts/lib/hud-wrapper-template.txt, the single source of truth; the statusLine
 * command comes from scripts/lib/hud-statusline.mjs, which the installer also uses.
 */

import console from 'node:console';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { buildStatusLineCommand, isOmcStatusLine } from './lib/hud-statusline.mjs';
import { stripLeadingUtf8Bom } from './lib/utf8-bom.mjs';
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
  const path = isWindows ? value.replace(/\\/g, '/') : value;
  return path.replace(/\/+$/, '');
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
    settings = JSON.parse(stripLeadingUtf8Bom(readFileSync(settingsPath, 'utf-8')));
  } catch (error) {
    console.error(`[OMC] ${settingsPath} is not valid JSON; fix it and run this script again (${error.message})`);
    process.exit(1);
  }
}

if (!settings.statusLine || isOmcStatusLine(settings.statusLine)) {
  const replacing = Boolean(settings.statusLine);
  settings.statusLine = {
    type: 'command',
    command: buildStatusLineCommand({
      windows: isWindows,
      defaultConfigDir: normalizePath(claudeDir) === normalizePath(join(homedir(), '.claude')),
      nodeBin: process.execPath,
      hudScriptPath: normalizePath(hudScriptPath),
      cacheWrapperPath,
    }),
  };
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  console.log(replacing
    ? '[OMC] Updated HUD statusLine in settings.json'
    : '[OMC] Configured HUD statusLine in settings.json');
} else {
  console.log('[OMC] statusLine is set by another tool; left unchanged. Edit settings.json to use the HUD.');
}
