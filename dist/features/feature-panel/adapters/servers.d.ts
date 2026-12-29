/**
 * The `mobile` and `gui` adapters of the feature panel: MCP servers that `omc mobile` and `omc gui` add to the OMC MCP registry,
 * which syncs them to the Claude and Codex config. `read` reads those files and starts no program. `apply` runs the command in a
 * child process. The mobile server is always added to the user scope, so the project's .mcp.json is never written.
 */
import type { FeatureAdapter } from '../types.js';
import { type SiteOf } from './command.js';
/** The mobile MCP server in the user scope: registered in the OMC registry or in the Claude or Codex config. */
export declare function mobileAdapter(siteOf?: SiteOf): FeatureAdapter;
/** The desktop control server. `omc gui install` adds it and refuses unless OMC_COMPUTER is 1. There is no command to remove it. */
export declare function guiAdapter(siteOf?: SiteOf): FeatureAdapter;
