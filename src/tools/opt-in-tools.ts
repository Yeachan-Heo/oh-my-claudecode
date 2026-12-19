/**
 * Tools of the opt-in groups (OMC_ENABLE_TOOLS). A group is off by default: its tools are registered only when the
 * group is named in OMC_ENABLE_TOOLS and not named in OMC_DISABLE_TOOLS. Each group adds one row to buildOptInTools.
 */

import type { ToolDef } from '../mcp/tool-registry.js';
import { tagCategory } from '../mcp/disable-tools.js';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { OPT_IN_GROUPS, isToolGroupEnabled } from '../../scripts/lib/tool-groups.mjs';
import { binaryTools } from './binary/tools.js';
import { sqliteTools } from './sqlite-tools.js';
import { createRenderMermaidTool } from './mermaid-tools.js';
import { archiveTools } from './archive-tools.js';
import { githubTools } from './github-tools.js';
import { gitlabTools } from './gitlab-tools.js';
import { telegramTools } from './telegram-tools.js';
import { codegraphTool } from './codegraph-tools.js';
import { hindsightTools } from './hindsight-tools.js';
import { researchLedgerTool } from './research-ledger-tools.js';
import { sshTools } from './ssh-tools.js';
import { artifactTools } from './artifact-tools.js';
import { artifactProviders } from './artifact/providers.js';
import { xReadTools } from './x-read-tools.js';
import { mediaFrameTool } from './media-tools.js';
import { documentTools } from './document-tools.js';
import { getCustomTools } from './custom/state.js';
import { customToolsReloadTool } from './custom/reload-tool.js';
import { xSearchKeyConfigured, xSearchTools } from './x-search-tools.js';
import { codeIndexTools } from './code-index-tools.js';

/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;

/** One short line per opt-in group, shown in the server instructions while the group is enabled. */
const GROUP_INSTRUCTIONS: Record<string, string> = {
  [TOOL_CATEGORIES.SQLITE]: 'sqlite: sqlite_read reads SQLite databases, read-only.',
  [TOOL_CATEGORIES.MERMAID]: 'mermaid: render_mermaid renders Mermaid diagrams to text.',
  [TOOL_CATEGORIES.ARCHIVE]: 'archive: archive_read lists and reads zip files.',
  [TOOL_CATEGORIES.CONFLICT]: 'conflict: conflict_list and conflict_resolve handle merge conflicts.',
  [TOOL_CATEGORIES.GITHUB]: 'github: github_view shows issues, pull requests and diffs.',
  [TOOL_CATEGORIES.GITLAB]: 'gitlab: gitlab_view reads merge requests, issues, files, pipelines and search.',
  [TOOL_CATEGORIES.TELEGRAM]: 'telegram: telegram_send_file sends a project file to a chat.',
  [TOOL_CATEGORIES.CODEGRAPH]: 'codegraph: codegraph answers questions about the code index.',
  [TOOL_CATEGORIES.HINDSIGHT]: 'hindsight: hindsight_recall, _retain and _reflect use a memory server.',
  [TOOL_CATEGORIES.RESEARCH]: 'research: research_ledger.',
  [TOOL_CATEGORIES.SSH]: 'ssh: ssh_exec runs a command on a registered host.',
  [TOOL_CATEGORIES.IMAGE]: 'image: generate_image creates and edits images.',
  [TOOL_CATEGORIES.BINARY]: 'binary: binary_open analyzes a binary with Ghidra; the other binary tools work on it.',
  [TOOL_CATEGORIES.ARTIFACT]: 'artifact: artifact_publish, artifact_list and artifact_delete publish files to a public URL.',
  [TOOL_CATEGORIES.X]: 'x: x_read reads an X post, profile or search through the xAI API.',
  [TOOL_CATEGORIES.CUSTOM]: 'custom: tools defined by the user in the custom tools directories.',
  [TOOL_CATEGORIES.DOCUMENT]: 'document: document_read reads the text of docx, xlsx, pptx, odt, ods, odp, epub, rtf, doc, xls and ppt files (the last three through LibreOffice).',
  [TOOL_CATEGORIES.CODE]: 'code: code_* tools find definitions and follow callers, tests and history in the project code.',
};

/**
 * Tools of the enabled opt-in groups, each tagged with its category. With the default environment the list is empty.
 * Each group step adds one row, for example:
 *   ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
 *     ? tagCategory(sqliteTools, TOOL_CATEGORIES.SQLITE) : []),
 */
export function buildOptInTools(env: OptInEnv = process.env): ToolDef[] {
  return [
    ...(isToolGroupEnabled(TOOL_CATEGORIES.BINARY, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(binaryTools as unknown as ToolDef[], TOOL_CATEGORIES.BINARY) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sqliteTools as unknown as ToolDef[], TOOL_CATEGORIES.SQLITE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MERMAID, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([createRenderMermaidTool()] as unknown as ToolDef[], TOOL_CATEGORIES.MERMAID)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ARCHIVE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(archiveTools as unknown as ToolDef[], TOOL_CATEGORIES.ARCHIVE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GITHUB, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(githubTools as unknown as ToolDef[], TOOL_CATEGORIES.GITHUB)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GITLAB, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(gitlabTools as unknown as ToolDef[], TOOL_CATEGORIES.GITLAB)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.TELEGRAM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(telegramTools, TOOL_CATEGORIES.TELEGRAM)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.CODEGRAPH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([codegraphTool], TOOL_CATEGORIES.CODEGRAPH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.HINDSIGHT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(hindsightTools, TOOL_CATEGORIES.HINDSIGHT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.RESEARCH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([researchLedgerTool as unknown as ToolDef], TOOL_CATEGORIES.RESEARCH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SSH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sshTools as unknown as ToolDef[], TOOL_CATEGORIES.SSH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.X, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(
          [...xReadTools, ...(xSearchKeyConfigured(env) ? xSearchTools : [])],
          TOOL_CATEGORIES.X,
        )
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ARTIFACT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(artifactTools({ providers: artifactProviders(env) }), TOOL_CATEGORIES.ARTIFACT)
      : []),
    // The media group is not named in OMC_ENABLE_TOOLS: its tool follows the media switch of the prompt hook.
    ...(env.OMC_MEDIA_UNDERSTANDING === '1' ? tagCategory([mediaFrameTool], TOOL_CATEGORIES.MEDIA) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.DOCUMENT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(documentTools as unknown as ToolDef[], TOOL_CATEGORIES.DOCUMENT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.CODE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(codeIndexTools as unknown as ToolDef[], TOOL_CATEGORIES.CODE)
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

/**
 * Server instructions for the enabled opt-in groups: one line per enabled group, in OPT_IN_GROUPS order.
 * undefined when no opt-in group is enabled, so the default server sends no instructions.
 */
export function optInInstructions(env: OptInEnv = process.env): string | undefined {
  const lines = OPT_IN_GROUPS.filter((group) =>
    isToolGroupEnabled(group, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS),
  ).map((group) => GROUP_INSTRUCTIONS[group]);
  return lines.length > 0 ? lines.join('\n') : undefined;
}
