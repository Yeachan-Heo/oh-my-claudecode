/**
 * Tools of the opt-in groups (OMC_ENABLE_TOOLS). A group is off by default: its tools are registered only when the
 * group is named in OMC_ENABLE_TOOLS and not named in OMC_DISABLE_TOOLS. Each group adds one row to buildOptInTools.
 */

import type { ToolDef } from '../mcp/tool-registry.js';
import { tagCategory } from '../mcp/disable-tools.js';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { OPT_IN_GROUPS, isToolGroupEnabled } from '../../scripts/lib/tool-groups.mjs';
import { isAcpEnabled } from '../acp/config.js';
import { acpTools } from './acp-tools.js';
import { telegramTools } from './telegram-tools.js';
import { homeassistantTools } from './homeassistant-tools.js';

/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;

/** One short line per opt-in group, shown in the server instructions while the group is enabled. */
const GROUP_INSTRUCTIONS: Record<string, string> = {
  [TOOL_CATEGORIES.SQLITE]: 'sqlite: sqlite_read reads SQLite databases, read-only.',
  [TOOL_CATEGORIES.MERMAID]: 'mermaid: render_mermaid renders Mermaid diagrams to text.',
  [TOOL_CATEGORIES.ARCHIVE]: 'archive: archive_read lists and reads zip, tar and tar.gz files.',
  [TOOL_CATEGORIES.CONFLICT]: 'conflict: conflict_list and conflict_resolve handle merge conflicts.',
  [TOOL_CATEGORIES.GITHUB]: 'github: github_view shows issues, pull requests and diffs.',
  [TOOL_CATEGORIES.TELEGRAM]: 'telegram: telegram_send_file sends a project file to a chat.',
  [TOOL_CATEGORIES.CODEGRAPH]: 'codegraph: codegraph answers questions about the code index.',
  [TOOL_CATEGORIES.HINDSIGHT]: 'hindsight: hindsight_recall, _retain and _reflect use a memory server.',
  [TOOL_CATEGORIES.RESEARCH]: 'research: research_start, research_ledger, research_exec, research_complete.',
  [TOOL_CATEGORIES.SSH]: 'ssh: ssh_exec runs a command on a registered host.',
  [TOOL_CATEGORIES.IMAGE]: 'image: generate_image creates and edits images.',
  [TOOL_CATEGORIES.ACP]: 'acp: acp_run sends one prompt to an external coding agent and returns its reply.',
  [TOOL_CATEGORIES.HOMEASSISTANT]: 'homeassistant: ha_list_entities, ha_get_state, ha_list_services and ha_call_service control Home Assistant.',
};

/**
 * Tools of the enabled opt-in groups, each tagged with its category. With the default environment the list is empty.
 * Each group step adds one row, for example:
 *   ...(groupOn(TOOL_CATEGORIES.SQLITE, env) ? tagCategory(sqliteTools, TOOL_CATEGORIES.SQLITE) : []),
 */
export function buildOptInTools(env: NodeJS.ProcessEnv = process.env): ToolDef[] {
  return [
    ...(groupOn(TOOL_CATEGORIES.TELEGRAM, env) ? tagCategory(telegramTools, TOOL_CATEGORIES.TELEGRAM) : []),
    ...(groupOn(TOOL_CATEGORIES.ACP, env) ? tagCategory(acpTools, TOOL_CATEGORIES.ACP) : []),
    ...(groupOn(TOOL_CATEGORIES.HOMEASSISTANT, env)
      ? tagCategory(homeassistantTools, TOOL_CATEGORIES.HOMEASSISTANT)
      : []),
  ];
}

/**
 * Named in OMC_ENABLE_TOOLS and not disabled; the acp group also needs the ACP switch OMC_ACP=1. The homeassistant
 * group is also switched on by OMC_HOMEASSISTANT=1.
 */
function groupOn(group: string, env: NodeJS.ProcessEnv): boolean {
  const enableList =
    group === TOOL_CATEGORIES.HOMEASSISTANT && env.OMC_HOMEASSISTANT === '1'
      ? `${env.OMC_ENABLE_TOOLS ?? ''},${group}`
      : env.OMC_ENABLE_TOOLS;
  if (!isToolGroupEnabled(group, enableList, env.OMC_DISABLE_TOOLS)) return false;
  return group !== TOOL_CATEGORIES.ACP || isAcpEnabled(env);
}

/**
 * Server instructions for the enabled opt-in groups: one line per enabled group, in OPT_IN_GROUPS order.
 * undefined when no opt-in group is enabled, so the default server sends no instructions.
 */
export function optInInstructions(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const lines = OPT_IN_GROUPS.filter((group) => groupOn(group, env)).map((group) => GROUP_INSTRUCTIONS[group]);
  return lines.length > 0 ? lines.join('\n') : undefined;
}
