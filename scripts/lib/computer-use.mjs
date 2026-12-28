/**
 * Shared predicates of the computer-use layer over the qwen-cua-driver MCP server (opt-in OMC_COMPUTER=1, default off). The
 * server name is not fixed, so a tool counts when the server segment of its MCP name contains `cua` in any letter case:
 * `mcp__qwen-cua-driver__type_text` and `mcp__cua__type_text` both match, `mcp__ops__evacuate_nodes` does not.
 * The PreToolUse matcher of hooks/hooks.json is the same pattern; a test checks that the two agree.
 */

// The server name, and the server segment of a tool name: `cua` in any letter case, before any `__`. The tool form is derived
// from it, so the rule is written once.
const COMPUTER_SERVER = /^(?:(?!__).)*[Cc][Uu][Aa]/;
const COMPUTER_TOOL = new RegExp(`^mcp__${COMPUTER_SERVER.source.slice(1)}`);

export function isComputerServer(serverName) {
  return typeof serverName === 'string' && COMPUTER_SERVER.test(serverName);
}

export function isComputerTool(toolName) {
  return typeof toolName === 'string' && COMPUTER_TOOL.test(toolName);
}

// The driver binary as the command, or as an argument, of a stdio entry: `qwen-cua-driver mcp`. Only the file name counts.
const COMPUTER_DRIVER = /cua-driver/i;

export function isComputerDriverEntry(command, args) {
  return [command, ...(Array.isArray(args) ? args : [])].some(
    (part) => typeof part === 'string' && COMPUTER_DRIVER.test(part.split(/[\\/]/).pop()),
  );
}

export function computerUseEnabled() {
  return process.env.OMC_COMPUTER === '1';
}
