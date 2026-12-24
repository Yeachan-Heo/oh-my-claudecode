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
import { sandboxTools as worktreeSandboxTools } from './sandbox-tools.js';
import { effectTools } from './effect-tools.js';
import { createRenderMermaidTool } from './mermaid-tools.js';
import { isAcpEnabled } from '../acp/config.js';
import { acpTools } from './acp-tools.js';
import { archiveTools } from './archive-tools.js';
import { binaryTools } from './binary/tools.js';
import { sqliteTools } from './sqlite-tools.js';
import { telegramTools } from './telegram-tools.js';
import { remoteTools } from './remote-tools.js';
import { githubTools } from './github-tools.js';
import { researchLedgerTool } from './research-ledger-tools.js';
import { documentTools } from './document-tools.js';
import { getCustomTools } from './custom/state.js';
import { customToolsReloadTool } from './custom/reload-tool.js';
import { artifactTools } from './artifact-tools.js';
import { artifactProviders } from './artifact/providers.js';
import { ctxCompressTool, ctxStatsTool } from './compress-tools.js';
import { outputFetchTool } from './output-tools.js';
import { memTools } from './mem-tools.js';
import { sandboxTools } from './sandbox/sandbox-tools.js';
import { reportFindingsTool } from './review-findings-tools.js';
import { secretTools } from './secret-tools.js';
import { researchCompleteTool, researchExecTool, researchStartTool } from './research-notebook-tools.js';
import { imageTools } from './image/tool.js';
import { ttsTools } from './tts/tool.js';
import { omcInfoTool } from './info-tools.js';

/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;

/** One short line per opt-in group, shown in the server instructions while the group is enabled. */
const GROUP_INSTRUCTIONS: Record<string, string> = {
  [TOOL_CATEGORIES.SQLITE]: 'sqlite: sqlite_read, read-only.',
  [TOOL_CATEGORIES.MERMAID]: 'mermaid: render_mermaid.',
  [TOOL_CATEGORIES.ARCHIVE]: 'archive: archive_read reads zips.',
  [TOOL_CATEGORIES.CONFLICT]: 'conflict: conflict_list/_resolve.',
  [TOOL_CATEGORIES.GITHUB]: 'github: github_view: issues, PRs.',
  [TOOL_CATEGORIES.TELEGRAM]: 'telegram: telegram_send_file.',
  [TOOL_CATEGORIES.CODEGRAPH]: 'codegraph: code queries.',
  [TOOL_CATEGORIES.HINDSIGHT]: 'hindsight: hindsight_recall/_retain/_reflect.',
  [TOOL_CATEGORIES.RESEARCH]: 'research: research_start, research_exec, research_complete, research_ledger.',
  [TOOL_CATEGORIES.SSH]: 'ssh: ssh_exec on hosts.',
  [TOOL_CATEGORIES.REMOTE]: 'remote: remote_task.',
  [TOOL_CATEGORIES.IMAGE]: 'image: generate_image, make_gif.',
  [TOOL_CATEGORIES.PATH]: 'path: oc_path edits JSON/YAML/MD.',
  [TOOL_CATEGORIES.GEOIP]: 'geoip: ip_lookup, local DB.',
  [TOOL_CATEGORIES.ACP]: 'acp: acp_run.',
  [TOOL_CATEGORIES.BINARY]: 'binary: binary_open runs Ghidra.',
  [TOOL_CATEGORIES.ARTIFACT]: 'artifact: artifact_publish/_list/_delete.',
  [TOOL_CATEGORIES.MEM]: 'mem: mem_search, _timeline, _get.',
  [TOOL_CATEGORIES.SANDBOX]: 'sandbox: snapshot/fork/destroy worktrees.',
  [TOOL_CATEGORIES.SANDBOX_RUN]: 'sandbox-run: sandbox_run/_batch (pass intent), store_add, output_*.',
  [TOOL_CATEGORIES.EFFECT]: 'effect: effect_commit.',
  [TOOL_CATEGORIES.CUSTOM]: 'custom: user tools.',
  [TOOL_CATEGORIES.DOCUMENT]: 'document: document_read.',
  [TOOL_CATEGORIES.REVIEW]: 'review: report_findings.',
  [TOOL_CATEGORIES.SECRETS]: 'secrets: secret_request/list/delete.',
  [TOOL_CATEGORIES.MEMORY_DIRECTIVES]: 'memory-directives: remove directive.',
  [TOOL_CATEGORIES.PATCH]: 'patch: apply_patch, _undo.',
  [TOOL_CATEGORIES.ENCODING]: 'encoding: text_read/text_edit.',
  [TOOL_CATEGORIES.COMPRESS]: 'compress: ctx_compress.',
  [TOOL_CATEGORIES.TTS]: 'tts: tts writes speech.',
  [TOOL_CATEGORIES.INFO]: 'info: omc_info.',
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
      ? tagCategory(
          [researchStartTool, researchLedgerTool, researchExecTool, researchCompleteTool].map((tool) => tool as unknown as ToolDef),
          TOOL_CATEGORIES.RESEARCH,
        )
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SSH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sshTools as unknown as ToolDef[], TOOL_CATEGORIES.SSH)
      : []),
    ...(groupOn(TOOL_CATEGORIES.MERMAID, env)
      ? tagCategory([createRenderMermaidTool()] as unknown as ToolDef[], TOOL_CATEGORIES.MERMAID)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.CODEGRAPH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([codegraphTool], TOOL_CATEGORIES.CODEGRAPH)
      : []),
    ...(groupOn(TOOL_CATEGORIES.ACP, env) ? tagCategory(acpTools, TOOL_CATEGORIES.ACP) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ARCHIVE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(archiveTools as unknown as ToolDef[], TOOL_CATEGORIES.ARCHIVE) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.BINARY, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(binaryTools as unknown as ToolDef[], TOOL_CATEGORIES.BINARY) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SANDBOX, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(worktreeSandboxTools as unknown as ToolDef[], TOOL_CATEGORIES.SANDBOX) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.EFFECT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? (tagCategory(effectTools, TOOL_CATEGORIES.EFFECT) as ToolDef[]) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GITHUB, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(githubTools as unknown as ToolDef[], TOOL_CATEGORIES.GITHUB)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.ARTIFACT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(artifactTools({ providers: artifactProviders(env) }), TOOL_CATEGORIES.ARTIFACT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.IMAGE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(imageTools, TOOL_CATEGORIES.IMAGE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.TTS, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(ttsTools, TOOL_CATEGORIES.TTS)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.DOCUMENT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(documentTools as unknown as ToolDef[], TOOL_CATEGORIES.DOCUMENT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.REMOTE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(remoteTools as unknown as ToolDef[], TOOL_CATEGORIES.REMOTE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(memTools as unknown as ToolDef[], TOOL_CATEGORIES.MEM) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SANDBOX_RUN, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sandboxTools as unknown as ToolDef[], TOOL_CATEGORIES.SANDBOX_RUN) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.COMPRESS, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? compressGroupTools(env) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.INFO, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([omcInfoTool], TOOL_CATEGORIES.INFO)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.REVIEW, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([reportFindingsTool as unknown as ToolDef], TOOL_CATEGORIES.REVIEW)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SECRETS, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(secretTools as unknown as ToolDef[], TOOL_CATEGORIES.SECRETS) : []),
  ];
}

/**
 * The output tools (output_search, output_fetch) are on with OMC_OUTPUT_INDEX=1, and with the sandbox-run group, whose replies name
 * them. OMC_DISABLE_TOOLS=output still hides them, by their category. Each registry adds them once, from this function.
 */
export function outputToolsEnabled(env: OptInEnv = process.env): boolean {
  return env.OMC_OUTPUT_INDEX === '1' || isToolGroupEnabled(TOOL_CATEGORIES.SANDBOX_RUN, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS);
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

// The compress group: ctx_compress, ctx_stats (left out by OMC_COMPRESS_STATS=off) and output_fetch, which reads the originals back
// by their hash. output_fetch keeps the output category, and it is left out when OMC_OUTPUT_INDEX=1 or the sandbox-run group
// already registers it.
function compressGroupTools(env: NodeJS.ProcessEnv): ToolDef[] {
  return [
    ...tagCategory([ctxCompressTool, ...(env.OMC_COMPRESS_STATS === 'off' ? [] : [ctxStatsTool])], TOOL_CATEGORIES.COMPRESS),
    ...(outputToolsEnabled(env) ? [] : tagCategory([outputFetchTool], TOOL_CATEGORIES.OUTPUT)),
  ] as unknown as ToolDef[];
}

/**
 * Server instructions for the enabled opt-in groups: one line per enabled group, in OPT_IN_GROUPS order.
 * undefined when no opt-in group is enabled, so the default server sends no instructions.
 */
export function optInInstructions(env: OptInEnv = process.env): string | undefined {
  const lines = OPT_IN_GROUPS.filter((group) => groupOn(group, env)).map((group) => GROUP_INSTRUCTIONS[group]);
  return lines.length > 0 ? lines.join('\n') : undefined;
}
