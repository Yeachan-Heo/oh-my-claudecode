/** Types of hud-statusline.mjs (the TypeScript installer imports it). */

export interface HudStatusLineCommandOptions {
  /** Quote with double quotes (Windows) instead of POSIX single-command escaping. */
  windows: boolean;
  /** The config dir is the default ~/.claude, so the command uses ${CLAUDE_CONFIG_DIR:-$HOME/.claude}. */
  defaultConfigDir: boolean;
  nodeBin: string;
  hudScriptPath: string;
  findNodePath?: string;
  cacheWrapperPath?: string;
}

/** The statusLine command that runs the HUD script. */
export function buildStatusLineCommand(options: HudStatusLineCommandOptions): string;

/** Whether a statusLine setting was written by OMC (its command names omc-hud). */
export function isOmcStatusLine(statusLine: unknown): boolean;
