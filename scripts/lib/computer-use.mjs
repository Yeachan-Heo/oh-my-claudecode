/**
 * Shared predicates of the computer-use layer over the qwen-cua-driver MCP server (opt-in OMC_COMPUTER=1, default off). The server
 * name is not fixed, so a tool counts when its MCP name contains `cua`: `mcp__qwen-cua-driver__type_text` and `mcp__cua__type_text`
 * both match.
 */

export function isComputerTool(toolName) {
  return typeof toolName === 'string' && /^mcp__.*cua/i.test(toolName);
}

export function computerUseEnabled() {
  return process.env.OMC_COMPUTER === '1';
}
