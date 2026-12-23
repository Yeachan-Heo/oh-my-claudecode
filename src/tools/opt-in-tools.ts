/**
 * Tools of the opt-in groups (OMC_ENABLE_TOOLS). A group is off by default: its tools are registered only when the
 * group is named in OMC_ENABLE_TOOLS and not named in OMC_DISABLE_TOOLS. Each group adds one row to buildOptInTools.
 */

import type { ToolDef } from '../mcp/tool-registry.js';
import { tagCategory } from '../mcp/disable-tools.js';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { OPT_IN_GROUPS, isToolGroupEnabled } from '../../scripts/lib/tool-groups.mjs';
import { ocPathTool } from './oc-path-tools.js';
import { ipLookupTool } from './geoip-tools.js';
import { projectMemoryRemoveDirectiveTool } from './memory-tools.js';
import { sshTools } from './ssh-tools.js';
import { patchTools } from './patch-tools.js';
import { encodingTools } from './encoding-tools.js';
import { hindsightTools } from './hindsight-tools.js';
import { codegraphTool } from './codegraph-tools.js';
import { sandboxTools } from './sandbox-tools.js';
import { effectTools } from './effect-tools.js';
import { createRenderMermaidTool } from './mermaid-tools.js';
import { isAcpEnabled } from '../acp/config.js';
import { acpTools } from './acp-tools.js';
import { archiveTools } from './archive-tools.js';
import { binaryTools } from './binary/tools.js';
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
import { patchTools } from './patch-tools.js';
import { encodingTools } from './encoding-tools.js';
||||||||| 60fd103643
=========
import { projectMemoryRemoveDirectiveTool } from './memory-tools.js';
>>>>>>>>> Temporary merge branch 2
=======
import { editTools } from './edit-tools.js';
import { debugTools } from './debug/tool.js';
import { patchTools } from './patch-tools.js';
import { encodingTools } from './encoding-tools.js';
import { projectMemoryRemoveDirectiveTool } from './memory-tools.js';
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
import { githubTools } from './github-tools.js';
import { researchLedgerTool } from './research-ledger-tools.js';
import { telegramTools } from './telegram-tools.js';
import { sqliteTools } from './sqlite-tools.js';
import { artifactTools } from './artifact-tools.js';
import { artifactProviders } from './artifact/providers.js';

/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;

<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
/** One short line per opt-in group, shown in the server instructions while the group is enabled. */
const GROUP_INSTRUCTIONS: Record<string, string> = {
  [TOOL_CATEGORIES.SQLITE]: 'sqlite: sqlite_read reads SQLite databases, read-only.',
  [TOOL_CATEGORIES.MERMAID]: 'mermaid: render_mermaid renders diagrams.',
  [TOOL_CATEGORIES.ARCHIVE]: 'archive: archive_read lists and reads zip files.',
  [TOOL_CATEGORIES.CONFLICT]: 'conflict: conflict_list, conflict_resolve.',
  [TOOL_CATEGORIES.GITHUB]: 'github: github_view shows issues, pull requests and diffs.',
  [TOOL_CATEGORIES.TELEGRAM]: 'telegram: telegram_send_file sends a file to a chat.',
  [TOOL_CATEGORIES.CODEGRAPH]: 'codegraph: codegraph queries the code index.',
  [TOOL_CATEGORIES.HINDSIGHT]: 'hindsight: hindsight_recall, _retain, _reflect.',
  [TOOL_CATEGORIES.RESEARCH]: 'research: research_ledger.',
  [TOOL_CATEGORIES.SSH]: 'ssh: ssh_exec runs a command on a registered host.',
  [TOOL_CATEGORIES.IMAGE]: 'image: generate_image creates and edits images.',
  [TOOL_CATEGORIES.PATH]: 'path: oc_path edits one JSON, YAML or Markdown value.',
  [TOOL_CATEGORIES.GEOIP]: 'geoip: ip_lookup, from a local database.',
  [TOOL_CATEGORIES.ACP]: 'acp: acp_run sends one prompt to an external coding agent.',
  [TOOL_CATEGORIES.BINARY]: 'binary: binary_open analyzes a binary with Ghidra.',
  [TOOL_CATEGORIES.ARTIFACT]: 'artifact: artifact_publish, _list, _delete.',
  [TOOL_CATEGORIES.SANDBOX]: 'sandbox: snapshot, fork, destroy, release and list worktrees.',
  [TOOL_CATEGORIES.EFFECT]: 'effect: effect_commit sends a protected effect.',
  [TOOL_CATEGORIES.MEMORY_DIRECTIVES]: 'memory-directives: project_memory_remove_directive.',
  [TOOL_CATEGORIES.PATCH]: 'patch: apply_patch and _undo.',
  [TOOL_CATEGORIES.ENCODING]: 'encoding: text_read, text_edit.',
};

||||||| merged common ancestors
/** One short line per opt-in group, shown in the server instructions while the group is enabled. */
const GROUP_INSTRUCTIONS: Record<string, string> = {
  [TOOL_CATEGORIES.SQLITE]: 'sqlite: sqlite_read reads SQLite databases, read-only.',
  [TOOL_CATEGORIES.MERMAID]: 'mermaid: render_mermaid renders Mermaid diagrams to text.',
  [TOOL_CATEGORIES.ARCHIVE]: 'archive: archive_read lists and reads zip files.',
  [TOOL_CATEGORIES.CONFLICT]: 'conflict: conflict_list and conflict_resolve handle merge conflicts.',
  [TOOL_CATEGORIES.GITHUB]: 'github: github_view shows issues, pull requests and diffs.',
  [TOOL_CATEGORIES.TELEGRAM]: 'telegram: telegram_send_file sends a file to a chat.',
  [TOOL_CATEGORIES.CODEGRAPH]: 'codegraph: codegraph answers questions about the code index.',
  [TOOL_CATEGORIES.HINDSIGHT]: 'hindsight: hindsight_recall, _retain and _reflect use a memory server.',
  [TOOL_CATEGORIES.RESEARCH]: 'research: research_ledger.',
  [TOOL_CATEGORIES.SSH]: 'ssh: ssh_exec runs a command on a registered host.',
  [TOOL_CATEGORIES.IMAGE]: 'image: generate_image creates and edits images.',
  [TOOL_CATEGORIES.PATH]: 'path: oc_path edits one JSON, YAML or Markdown value.',
  [TOOL_CATEGORIES.GEOIP]: 'geoip: ip_lookup, from a local database.',
  [TOOL_CATEGORIES.ACP]: 'acp: acp_run sends one prompt to an external coding agent.',
  [TOOL_CATEGORIES.BINARY]: 'binary: binary_open analyzes a binary with Ghidra.',
<<<<<<<<< Temporary merge branch 1
  [TOOL_CATEGORIES.ARTIFACT]: 'artifact: artifact_publish, _list and _delete publish files.',
  [TOOL_CATEGORIES.PATCH]: 'patch: apply_patch edits files; apply_patch_undo reverts it.',
  [TOOL_CATEGORIES.ENCODING]: 'encoding: text_read and text_edit handle files in any text encoding.',
||||||||| 60fd103643
  [TOOL_CATEGORIES.ARTIFACT]: 'artifact: artifact_publish, artifact_list and artifact_delete publish files.',
=========
  [TOOL_CATEGORIES.ARTIFACT]: 'artifact: artifact_publish, artifact_list and artifact_delete publish files.',
  [TOOL_CATEGORIES.MEMORY_DIRECTIVES]: 'memory-directives: project_memory_remove_directive removes a project memory directive by id.',
>>>>>>>>> Temporary merge branch 2
};

=======
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
/**
 * Tools of the enabled opt-in groups, each tagged with its category. With the default environment the list is empty.
 * Each group adds one row, for example:
 *   ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
 *     ? tagCategory(sqliteTools, TOOL_CATEGORIES.SQLITE) : []),
 */
export function buildOptInTools(env: OptInEnv = process.env): ToolDef[] {
  return [
    ...(isToolGroupEnabled(TOOL_CATEGORIES.PATH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([ocPathTool] as unknown as ToolDef[], TOOL_CATEGORIES.PATH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GEOIP, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([ipLookupTool as unknown as ToolDef], TOOL_CATEGORIES.GEOIP)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEMORY_DIRECTIVES, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? [{ ...(projectMemoryRemoveDirectiveTool as unknown as ToolDef), category: TOOL_CATEGORIES.MEMORY_DIRECTIVES }]
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.TELEGRAM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(telegramTools, TOOL_CATEGORIES.TELEGRAM)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.PATCH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(patchTools as unknown as ToolDef[], TOOL_CATEGORIES.PATCH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ENCODING, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(encodingTools as unknown as ToolDef[], TOOL_CATEGORIES.ENCODING)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sqliteTools as unknown as ToolDef[], TOOL_CATEGORIES.SQLITE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.HINDSIGHT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(hindsightTools, TOOL_CATEGORIES.HINDSIGHT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.RESEARCH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([researchLedgerTool as unknown as ToolDef], TOOL_CATEGORIES.RESEARCH)
      : []),
    ...(groupOn(TOOL_CATEGORIES.MERMAID, env)
      ? tagCategory([createRenderMermaidTool()] as unknown as ToolDef[], TOOL_CATEGORIES.MERMAID)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SSH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sshTools as unknown as ToolDef[], TOOL_CATEGORIES.SSH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.CODEGRAPH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([codegraphTool], TOOL_CATEGORIES.CODEGRAPH)
      : []),
    ...(groupOn(TOOL_CATEGORIES.ACP, env) ? tagCategory(acpTools, TOOL_CATEGORIES.ACP) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ARCHIVE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(archiveTools as unknown as ToolDef[], TOOL_CATEGORIES.ARCHIVE) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.BINARY, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(binaryTools as unknown as ToolDef[], TOOL_CATEGORIES.BINARY) : []),
<<<<<<< 6df73afe723298c034601bd04a8a5426521bb4f4
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SANDBOX, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sandboxTools as unknown as ToolDef[], TOOL_CATEGORIES.SANDBOX) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.EFFECT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? (tagCategory(effectTools, TOOL_CATEGORIES.EFFECT) as ToolDef[]) : []),
||||||| merged common ancestors
<<<<<<<<< Temporary merge branch 1
    ...(isToolGroupEnabled(TOOL_CATEGORIES.PATCH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(patchTools as unknown as ToolDef[], TOOL_CATEGORIES.PATCH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ENCODING, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(encodingTools as unknown as ToolDef[], TOOL_CATEGORIES.ENCODING)
      : []),
||||||||| 60fd103643
=========
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEMORY_DIRECTIVES, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? [{ ...(projectMemoryRemoveDirectiveTool as unknown as ToolDef), category: TOOL_CATEGORIES.MEMORY_DIRECTIVES }]
      : []),
>>>>>>>>> Temporary merge branch 2
=======
    ...(isToolGroupEnabled(TOOL_CATEGORIES.EDIT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(editTools as unknown as ToolDef[], TOOL_CATEGORIES.EDIT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.DEBUG, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(debugTools as unknown as ToolDef[], TOOL_CATEGORIES.DEBUG)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.PATCH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(patchTools as unknown as ToolDef[], TOOL_CATEGORIES.PATCH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ENCODING, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(encodingTools as unknown as ToolDef[], TOOL_CATEGORIES.ENCODING)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEMORY_DIRECTIVES, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? [{ ...(projectMemoryRemoveDirectiveTool as unknown as ToolDef), category: TOOL_CATEGORIES.MEMORY_DIRECTIVES }]
      : []),
>>>>>>> 82f282ac84d546816748fb918fd4024c89df9199
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GITHUB, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(githubTools as unknown as ToolDef[], TOOL_CATEGORIES.GITHUB)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ARTIFACT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(artifactTools({ providers: artifactProviders(env) }), TOOL_CATEGORIES.ARTIFACT)
      : []),
  ];
}

/** Named in OMC_ENABLE_TOOLS and not disabled; the acp group also needs the ACP switch OMC_ACP=1. */
function groupOn(group: string, env: OptInEnv = process.env): boolean {
  if (!isToolGroupEnabled(group, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)) return false;
  return group !== TOOL_CATEGORIES.ACP || isAcpEnabled(env);
}

/**
 * Server instructions for the opt-in groups: one index line that names each group with a registered tool, in
 * OPT_IN_GROUPS order. `tools` is the list the server exposes (after OMC_DISABLE_TOOLS): every registration gate has
 * already decided what is in it, so a group is listed only when the list holds one of its tools. undefined when no
 * group is listed, so the default server sends no instructions.
 */
export function optInInstructions(tools: ToolDef[]): string | undefined {
  if (!Array.isArray(tools)) {
    throw new TypeError(`optInInstructions(tools) takes the exposed tool list (ToolDef[]), got ${typeof tools}`);
  }
  const groups = OPT_IN_GROUPS.filter((group) => tools.some((tool) => tool.category === group));
  return groups.length > 0 ? `Opt-in tool groups on: ${groups.join(', ')}` : undefined;
}
