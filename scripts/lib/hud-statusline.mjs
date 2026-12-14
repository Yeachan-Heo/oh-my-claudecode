/**
 * HUD statusLine command and OMC statusLine detection. Shared by
 * src/installer/index.ts and scripts/hud-setup.mjs so both write the same command.
 */

function quoteShellArg(value, windows) {
  // Normalize Windows separators before escaping shell expansions in both paths.
  const path = windows ? value.replace(/\\/g, '/') : value;
  return `"${path.replace(/["\\$`]/g, '\\$&')}"`;
}

/**
 * @param {{ windows: boolean, defaultConfigDir: boolean, nodeBin: string, hudScriptPath: string, findNodePath?: string, cacheWrapperPath?: string }} options
 */
export function buildStatusLineCommand({ windows, defaultConfigDir, nodeBin, hudScriptPath, findNodePath, cacheWrapperPath }) {
  const quote = (value) => quoteShellArg(value, windows);

  if (windows) {
    return `${quote(nodeBin)} ${quote(hudScriptPath)}`;
  }

  if (cacheWrapperPath) {
    if (defaultConfigDir) {
      return 'sh ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hud/omc-hud-cache.sh ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hud/omc-hud.mjs';
    }

    return `sh ${quote(cacheWrapperPath)} ${quote(hudScriptPath)}`;
  }

  if (defaultConfigDir) {
    if (findNodePath) {
      return 'sh ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hud/find-node.sh ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hud/omc-hud.mjs';
    }

    return 'node ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hud/omc-hud.mjs';
  }

  if (findNodePath) {
    return `sh ${quote(findNodePath)} ${quote(hudScriptPath)}`;
  }

  return `node ${quote(hudScriptPath)}`;
}

/**
 * Detect whether a statusLine config belongs to oh-my-claudecode: its command
 * names an omc-hud script. Legacy string format and object format are both checked.
 */
export function isOmcStatusLine(statusLine) {
  if (!statusLine) return false;
  // Legacy string format (pre-v4.5): "~/.claude/hud/omc-hud.mjs"
  if (typeof statusLine === 'string') {
    return statusLine.includes('omc-hud');
  }
  // Current object format: { type: "command", command: "node ...omc-hud.mjs" }
  if (typeof statusLine === 'object' && typeof statusLine.command === 'string') {
    return statusLine.command.includes('omc-hud');
  }
  return false;
}
