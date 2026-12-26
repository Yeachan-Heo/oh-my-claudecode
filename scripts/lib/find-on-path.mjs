/* global process */
/**
 * Lookup of an executable on PATH. Used by the MCP health check (scripts/lib/mcp-health.mjs), which runs at session start.
 *
 * Only stat runs here; no process is started.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';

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
