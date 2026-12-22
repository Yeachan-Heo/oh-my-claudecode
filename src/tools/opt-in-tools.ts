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
import { sshTools } from './ssh-tools.js';
import { hindsightTools } from './hindsight-tools.js';
import { codegraphTool } from './codegraph-tools.js';
import { createRenderMermaidTool } from './mermaid-tools.js';
import { isAcpEnabled } from '../acp/config.js';
import { acpTools } from './acp-tools.js';
import { archiveTools } from './archive-tools.js';
import { binaryTools } from './binary/tools.js';
import { editTools } from './edit-tools.js';
import { debugTools } from './debug/tool.js';
import { patchTools } from './patch-tools.js';
import { encodingTools } from './encoding-tools.js';
import { projectMemoryRemoveDirectiveTool } from './memory-tools.js';
import { githubTools } from './github-tools.js';
import { researchLedgerTool } from './research-ledger-tools.js';
import { telegramTools } from './telegram-tools.js';
import { sqliteTools } from './sqlite-tools.js';
import { projectMemoryRemoveDirectiveTool } from './memory-tools.js';
import { documentTools } from './document-tools.js';
import { getCustomTools } from './custom/state.js';
import { customToolsReloadTool } from './custom/reload-tool.js';
import { artifactTools } from './artifact-tools.js';
import { artifactProviders } from './artifact/providers.js';
import { researchCompleteTool, researchExecTool, researchStartTool } from './research-notebook-tools.js';
import { imageTools } from './image/tool.js';
import { omcInfoTool } from './info-tools.js';
import { memTools } from './mem-tools.js';
import { sandboxTools } from './sandbox/sandbox-tools.js';
import { conflictTools } from './conflict-tools.js';

/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;

/** One short line per opt-in group, shown in the server instructions while the group is enabled. */
const GROUP_INSTRUCTIONS: Record<string, string> = {
  [TOOL_CATEGORIES.SQLITE]: 'sqlite: sqlite_read reads databases, read-only.',
  [TOOL_CATEGORIES.MERMAID]: 'mermaid: render_mermaid draws diagrams as text.',
  [TOOL_CATEGORIES.ARCHIVE]: 'archive: archive_read reads zip files.',
  [TOOL_CATEGORIES.CONFLICT]: 'conflict: conflict_list, conflict_resolve.',
  [TOOL_CATEGORIES.GITHUB]: 'github: github_view shows issues, PRs, diffs.',
  [TOOL_CATEGORIES.TELEGRAM]: 'telegram: telegram_send_file sends a file.',
  [TOOL_CATEGORIES.CODEGRAPH]: 'codegraph: codegraph queries the code index.',
  [TOOL_CATEGORIES.HINDSIGHT]: 'hindsight: hindsight_recall, _retain, _reflect.',
  [TOOL_CATEGORIES.RESEARCH]: 'research: research_start, research_exec, research_complete, research_ledger.',
  [TOOL_CATEGORIES.SSH]: 'ssh: ssh_exec runs commands on registered hosts.',
  [TOOL_CATEGORIES.IMAGE]: 'image: generate_image, make_gif: images and GIFs.',
  [TOOL_CATEGORIES.PATH]: 'path: oc_path edits one JSON, YAML or Markdown value.',
  [TOOL_CATEGORIES.GEOIP]: 'geoip: ip_lookup, from a local database.',
  [TOOL_CATEGORIES.ACP]: 'acp: acp_run prompts an external coding agent.',
  [TOOL_CATEGORIES.BINARY]: 'binary: binary_open analyzes a binary with Ghidra.',
  [TOOL_CATEGORIES.ARTIFACT]: 'artifact: artifact_publish, artifact_list and artifact_delete publish files.',
  [TOOL_CATEGORIES.MEMORY_DIRECTIVES]: 'memory-directives: project_memory_remove_directive removes a directive by id.',
  [TOOL_CATEGORIES.CUSTOM]: 'custom: user-defined tools in custom tool directories.',
  [TOOL_CATEGORIES.DOCUMENT]: 'document: document_read reads docx, xlsx, pptx text.',
  [TOOL_CATEGORIES.INFO]: 'info: omc_info reports the harness state.',
  [TOOL_CATEGORIES.PATCH]: 'patch: apply_patch edits files; apply_patch_undo reverts it.',
  [TOOL_CATEGORIES.ENCODING]: 'encoding: text_read and text_edit handle files in any text encoding.',
};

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
    ...(isToolGroupEnabled(TOOL_CATEGORIES.TELEGRAM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(telegramTools, TOOL_CATEGORIES.TELEGRAM)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sqliteTools as unknown as ToolDef[], TOOL_CATEGORIES.SQLITE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEMORY_DIRECTIVES, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? [{ ...(projectMemoryRemoveDirectiveTool as unknown as ToolDef), category: TOOL_CATEGORIES.MEMORY_DIRECTIVES }]
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.HINDSIGHT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(hindsightTools, TOOL_CATEGORIES.HINDSIGHT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.RESEARCH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(
          [researchStartTool, researchLedgerTool, researchExecTool, researchCompleteTool].map((tool) => tool as unknown as ToolDef),
          TOOL_CATEGORIES.RESEARCH,
        )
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
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GITHUB, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(githubTools as unknown as ToolDef[], TOOL_CATEGORIES.GITHUB)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ARTIFACT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(artifactTools({ providers: artifactProviders(env) }), TOOL_CATEGORIES.ARTIFACT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.DOCUMENT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(documentTools as unknown as ToolDef[], TOOL_CATEGORIES.DOCUMENT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.IMAGE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(imageTools, TOOL_CATEGORIES.IMAGE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.INFO, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([omcInfoTool], TOOL_CATEGORIES.INFO)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(memTools as unknown as ToolDef[], TOOL_CATEGORIES.MEM) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SANDBOX, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sandboxTools as unknown as ToolDef[], TOOL_CATEGORIES.SANDBOX) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.CONFLICT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(conflictTools as unknown as ToolDef[], TOOL_CATEGORIES.CONFLICT)
      : []),
  ];
}

/**
 * Tools of the custom group: custom_tools_reload and the custom tools loaded by the standalone server. The group is served by
 * the standalone registry only (tool-registry.ts buildAllTools). Only the standalone server configures the custom tool source
 * (standalone-server.ts main), so the in-process server (omc-tools-server.ts) and the SDK aggregate (tools/index.ts) leave it out.
 */
export function buildCustomTools(env: OptInEnv = process.env): ToolDef[] {
  return isToolGroupEnabled(TOOL_CATEGORIES.CUSTOM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
    ? tagCategory([customToolsReloadTool, ...getCustomTools()], TOOL_CATEGORIES.CUSTOM)
    : [];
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
