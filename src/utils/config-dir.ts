/**
 * Claude Code Configuration Directory Resolution
 *
 * Resolves the active Claude Code configuration directory, honouring
 * CLAUDE_CONFIG_DIR (absolute, ~-prefixed, or relative to the working directory) with fallback to
 * ~/.claude.  Trailing separators are stripped; filesystem roots are
 * preserved.
 *
 * Multi-surface mirrors (keep in sync):
 *   scripts/lib/config-dir.mjs   — ESM hook/HUD runtime
 *   scripts/lib/config-dir.sh    — POSIX shell runtime
 */

import { join, normalize, parse, sep } from 'path';
import { homedir } from 'os';

/**
 * Strip a single trailing path separator (preserve filesystem root).
 * @internal Shared with scripts/lib/config-dir.{mjs,cjs,sh} — keep in sync.
 */
function stripTrailingSep(p: string): string {
  if (!p.endsWith(sep)) {
    return p;
  }
  return p === parse(p).root ? p : p.slice(0, -1);
}

/**
 * The default Claude Code configuration directory, ~/.claude, ignoring CLAUDE_CONFIG_DIR.
 * Used where the host runs without a saved config dir and the environment of omc must not decide the path.
 */
export function getDefaultClaudeConfigDir(): string {
  return stripTrailingSep(normalize(join(homedir(), '.claude')));
}

/**
 * Resolve the Claude Code configuration directory.
 *
 * Honours CLAUDE_CONFIG_DIR (absolute, ~-prefixed, or relative to the working directory), then
 * OMC_CLAUDE_CONFIG_DIR (set by the provider worker wrapper for a child whose
 * environment was scrubbed of CLAUDE_CONFIG_DIR), with fallback to ~/.claude.
 * The shell helpers (scripts/lib/config-dir.sh, skills/omc-doctor/config-dir.sh) take the same fallback.
 * Trailing separators are stripped; filesystem roots are preserved.
 */
export function getClaudeConfigDir(): string {
  const home = homedir();
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim() || process.env.OMC_CLAUDE_CONFIG_DIR?.trim();

  if (!configured) {
    return getDefaultClaudeConfigDir();
  }

  if (configured === '~') {
    return stripTrailingSep(normalize(home));
  }

  if (configured.startsWith('~/') || configured.startsWith('~\\')) {
    return stripTrailingSep(normalize(join(home, configured.slice(2))));
  }

  return stripTrailingSep(normalize(configured));
}

/**
 * Resolve the OMC global configuration/cache directory under the active Claude
 * config dir. This keeps hook/updater/HUD caches aligned with CLAUDE_CONFIG_DIR
 * instead of mixing in ~/.omc.
 */
export function getOmcConfigDir(): string {
  return join(getClaudeConfigDir(), '.omc');
}

/** Resolve the canonical update-check cache file path. */
export function getUpdateCheckCachePath(): string {
  return join(getOmcConfigDir(), 'update-check.json');
}
