/**
 * Shared predicates of the computer-use layer over the qwen-cua-driver MCP server (opt-in OMC_COMPUTER=1, default off). The
 * server name is not fixed, so a tool counts when the server segment of its MCP name contains `cua` in any letter case:
 * `mcp__qwen-cua-driver__type_text` and `mcp__cua__type_text` both match, `mcp__ops__evacuate_nodes` does not.
 * The PreToolUse matcher of hooks/hooks.json is the same pattern; a test checks that the two agree.
 */

const COMPUTER_TOOL = /^mcp__(?:(?!__).)*[Cc][Uu][Aa]/;

export function isComputerTool(toolName) {
  return typeof toolName === 'string' && COMPUTER_TOOL.test(toolName);
}

export function computerUseEnabled() {
  return process.env.OMC_COMPUTER === '1';
}
