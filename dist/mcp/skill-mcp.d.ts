/**
 * MCP servers that a skill declares in its `mcp-servers` frontmatter. A server starts at its first call; the calls that
 * follow, and the calls that arrive together with the first one, share that connection. The idea comes from
 * oh-my-openagent's skill MCP manager; no code was copied.
 *
 * Declarations come from the builtin skills, from the user's skills (CLAUDE_CONFIG_DIR/skills) and from the project's
 * skills (.omc/skills, .claude/skills). A project skill is used only with OMC_TRUST_PROJECT_TOOLS=1 and project skills
 * trusted (OMC_TRUST_PROJECT_SKILLS not 0 or false). disableProjectSkills skips project skills even then, and disableRemoteMcp
 * refuses http and sse servers before they are dialed.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { SkillMcpConfig } from '../features/builtin-skills/types.js';
import type { ToolDef } from './tool-registry.js';
/**
 * The MCP servers that a skill declares. A project skill is skipped unless it is trusted; when only a skipped project skill
 * has the name, the error says so.
 */
export declare function skillMcpServers(skill: string, cwd?: string): SkillMcpConfig;
/**
 * Connects a client within the limit, which covers the transport's start and the initialize request. The SDK's start has no
 * limit of its own, so a server that never sends its endpoint would hold the start forever. A server that misses the limit
 * is closed, so its stream or child process does not stay open.
 */
export declare function connectWithLimit(client: Client, transport: Transport, limitMs?: number): Promise<void>;
/** The tools of the skill MCP servers. Registered by the tool registry. */
export declare const skillMcpTools: ToolDef[];
/**
 * Closes every connection of a skill server. Called when the standalone server shuts down. `final` also refuses any later
 * start, because the process is about to exit.
 */
export declare function closeAllSkillMcp(options?: {
    final?: boolean;
}): Promise<void>;
