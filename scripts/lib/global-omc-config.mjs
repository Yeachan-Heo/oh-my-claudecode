// Reads the global OMC config.json for the Stop hooks (scripts/code-simplifier.mjs and scripts/stop-dispatch.mjs). Mirrors
// src/utils/paths.ts:getGlobalOmcConfigCandidates('config.json'): OMC_HOME alone when set; otherwise the XDG config root on
// Linux/Unix, then the legacy ~/.omc fallback. The first file that exists wins. Importing this module has no side effects.

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

function readJsonFile(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

function getGlobalOmcConfigCandidates() {
  const explicitRoot = process.env.OMC_HOME?.trim();
  if (explicitRoot) return [join(explicitRoot, 'config.json')];

  const home = process.platform === 'win32'
    ? process.env.USERPROFILE || process.env.HOME || homedir()
    : process.env.HOME || homedir();
  const legacy = join(home, '.omc', 'config.json');
  if (process.platform === 'win32' || process.platform === 'darwin') return [legacy];

  const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return [...new Set([join(configHome, 'omc', 'config.json'), legacy])];
}

/** The parsed global config, or null when no file exists or it does not parse. */
export function readGlobalOmcConfig() {
  for (const configPath of getGlobalOmcConfigCandidates()) {
    if (existsSync(configPath)) return readJsonFile(configPath);
  }
  return null;
}

/** codeSimplifier.enabled in the global config; off when unset or unreadable. */
export function isCodeSimplifierEnabled(config) {
  return config?.codeSimplifier?.enabled === true;
}
