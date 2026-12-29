/**
 * Claude Code Configuration Directory Resolution
 *
 * Resolves the active Claude Code configuration directory, honouring
 * CLAUDE_CONFIG_DIR (absolute path, or ~-prefixed) with fallback to
 * ~/.claude.  Trailing separators are stripped; filesystem roots are
 * preserved.
 *
 * Multi-surface mirrors (keep in sync):
 *   scripts/lib/config-dir.mjs   — ESM hook/HUD runtime
 *   scripts/lib/config-dir.sh    — POSIX shell runtime
 */
/**
 * The default Claude Code configuration directory, ~/.claude, ignoring CLAUDE_CONFIG_DIR.
 * Used where the host runs without a saved config dir and the environment of omc must not decide the path.
 */
export declare function getDefaultClaudeConfigDir(): string;
/**
 * Resolve the Claude Code configuration directory.
 *
 * Honours CLAUDE_CONFIG_DIR (absolute path, or ~-prefixed), then
 * OMC_CLAUDE_CONFIG_DIR (set by the provider worker wrapper for a child whose
 * environment was scrubbed of CLAUDE_CONFIG_DIR), with fallback to ~/.claude.
 * The shell helpers (scripts/lib/config-dir.sh, skills/omc-doctor/config-dir.sh) take the same fallback.
 * Trailing separators are stripped; filesystem roots are preserved.
 */
export declare function getClaudeConfigDir(): string;
/**
 * Resolve the OMC global configuration/cache directory under the active Claude
 * config dir. This keeps hook/updater/HUD caches aligned with CLAUDE_CONFIG_DIR
 * instead of mixing in ~/.omc.
 */
export declare function getOmcConfigDir(): string;
/** Resolve the canonical update-check cache file path. */
export declare function getUpdateCheckCachePath(): string;
