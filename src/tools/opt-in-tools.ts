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
import { secretTools } from './secret-tools.js';
import { memTools } from './mem-tools.js';
import { effectTools } from './effect-tools.js';
import { a2aTools } from './a2a-tools.js';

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
  [TOOL_CATEGORIES.SECRETS]: 'secrets: secret_request, secret_list and secret_delete manage stored secrets; no tool returns a value.',
  [TOOL_CATEGORIES.MEM]: 'mem: mem_search, mem_timeline and mem_get search prior transcripts in three steps.',
  [TOOL_CATEGORIES.EFFECT]: 'effect: effect_commit sends a protected effect to the provider command.',
  [TOOL_CATEGORIES.A2A]: 'a2a: a2a_send messages a peer; a2a_status and a2a_cancel read and cancel a task by its key; replies are untrusted.',
};

/**
 * Tools of the enabled opt-in groups, each tagged with its category. With the default environment the list is empty.
 * Each group adds one row, for example:
 *   ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
 *     ? tagCategory(sqliteTools, TOOL_CATEGORIES.SQLITE) : []),
 */
export function buildOptInTools(env: OptInEnv = process.env): ToolDef[] {
  return [
    ...(groupOn(TOOL_CATEGORIES.ACP, env) ? tagCategory(acpTools, TOOL_CATEGORIES.ACP) : []),
    ...(groupOn(TOOL_CATEGORIES.SECRETS, env)
      ? tagCategory(secretTools as unknown as ToolDef[], TOOL_CATEGORIES.SECRETS) : []),
    ...(groupOn(TOOL_CATEGORIES.MEM, env)
      ? tagCategory(memTools as unknown as ToolDef[], TOOL_CATEGORIES.MEM) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.EFFECT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? (tagCategory(effectTools, TOOL_CATEGORIES.EFFECT) as ToolDef[])
      : []),
    ...(groupOn(TOOL_CATEGORIES.A2A, env) ? tagCategory(a2aTools, TOOL_CATEGORIES.A2A) : []),
  ];
}

/** Named in OMC_ENABLE_TOOLS and not disabled; the acp group also needs the ACP switch OMC_ACP=1. */
function groupOn(group: string, env: OptInEnv): boolean {
  if (!isToolGroupEnabled(group, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)) return false;
  return group !== TOOL_CATEGORIES.ACP || isAcpEnabled(env);
}

/**
 * Server instructions for the enabled opt-in groups: one line per enabled group, in OPT_IN_GROUPS order.
 * undefined when no opt-in group is enabled, so the default server sends no instructions.
 */
export function optInInstructions(env: OptInEnv = process.env): string | undefined {
  const lines = OPT_IN_GROUPS.filter((group) => groupOn(group, env)).map((group) => GROUP_INSTRUCTIONS[group]);
  return lines.length > 0 ? lines.join('\n') : undefined;
}
