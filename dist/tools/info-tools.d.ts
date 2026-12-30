/**
 * omc_info: one report of the harness state for the model. It shows the OMC version and host, the state paths, the
 * OMC_*, ANTHROPIC_* and CLAUDE_* variables that are set (values of secret-named ones are masked), the tool groups,
 * the built-in surface and the custom tools, the permission mode of the session, the active modes, the hook conflicts
 * and the LSP servers. Opt-in group `info` (OMC_ENABLE_TOOLS=info). Read-only; the text is framed as untrusted output.
 *
 * The registry and the command modules are loaded on call: the registry imports this module through opt-in-tools.ts.
 */
import type { ToolDef } from '../mcp/tool-registry.js';
export declare const omcInfoTool: ToolDef;
