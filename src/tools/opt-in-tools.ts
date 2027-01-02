/**
 * Tools of the opt-in groups (OMC_ENABLE_TOOLS). A group is off by default: its tools are registered only when the
 * group is named in OMC_ENABLE_TOOLS and not named in OMC_DISABLE_TOOLS; the default-on groups (DEFAULT_ON_GROUPS) need no name and are listed by buildDefaultOnTools. Each group adds one row to buildOptInTools.
 */

import type { ToolDef } from '../mcp/tool-registry.js';
import { tagCategory } from '../mcp/disable-tools.js';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { OPT_IN_GROUPS, isToolGroupEnabled } from '../../scripts/lib/tool-groups.mjs';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { ocPathTool } from './oc-path-tools.js';
import { ipLookupTool } from './geoip-tools.js';
import { projectMemoryRemoveDirectiveTool } from './memory-tools.js';
import { sshTools } from './ssh-tools.js';
import { editTools } from './edit-tools.js';
import { debugTools } from './debug/tool.js';
import { patchTools } from './patch-tools.js';
import { encodingTools } from './encoding-tools.js';
import { hindsightTools } from './hindsight-tools.js';
import { codegraphTool } from './codegraph-tools.js';
import { sandboxTools as worktreeSandboxTools } from './sandbox-tools.js';
import { effectTools } from './effect-tools.js';
import { createRenderMermaidTool } from './mermaid-tools.js';
import { isAcpEnabled } from '../acp/config.js';
import { voiceCallEnabled } from '../voice/calls/config.js';
import { acpTools } from './acp-tools.js';
import { archiveTools } from './archive-tools.js';
import { binaryTools } from './binary/tools.js';
import { sqliteTools } from './sqlite-tools.js';
import { gitlabTools } from './gitlab-tools.js';
import { telegramTools } from './telegram-tools.js';
import { xReadTools } from './x-read-tools.js';
import { mediaFrameTool, mediaReadTool } from './media-tools.js';
import { remoteTools } from './remote-tools.js';
import { githubTools } from './github-tools.js';
import { githubPublishTools } from './github-publish.js';
import { researchLedgerTool } from './research-ledger-tools.js';
import { documentTools } from './document-tools.js';
import { getCustomTools } from './custom/state.js';
import { customToolsReloadTool } from './custom/reload-tool.js';
import { xSearchKeyConfigured, xSearchTools } from './x-search-tools.js';
import { codeIndexTools } from './code-index-tools.js';
import { artifactTools } from './artifact-tools.js';
import { artifactProviders } from './artifact/providers.js';
import { sshFileTools } from './ssh-file-tools.js';
import { conflictTools } from './conflict-tools.js';
import { roomTools } from './room-tools.js';
import { jqTools } from './jq-tools.js';
import { createCompressTools } from './compress-tools.js';
import { outputFetchTool } from './output-tools.js';
import { memTools } from './mem-tools.js';
import { sandboxTools } from './sandbox/sandbox-tools.js';
import { offloadTools } from './offload-tools.js';
import { homeassistantTools } from './homeassistant-tools.js';
import { voiceTools } from './voice-call-tools.js';
import { reportFindingsTool } from './review-findings-tools.js';
import { secretTools } from './secret-tools.js';
import { a2aTools } from './a2a-tools.js';
import { testReportTools } from './test-report-tools.js';
import { buildWebSearchTools } from './web-search-tools.js';
import { researchCompleteTool, researchExecTool, researchStartTool } from './research-notebook-tools.js';
import { imageTools } from './image/tool.js';
import { ttsTools } from './tts/tool.js';
import { omcInfoTool } from './info-tools.js';
import { mediaToolsFor } from './media/tool.js';
import { musicTools } from './media/music.js';
import { meetingsTools } from './meetings-tool.js';
import { visionTools } from './vision/index.js';

// github_publish writes and has a group of its own; github_identity_status only reads and stays in the github group.
const githubWriteTools = githubPublishTools.filter((tool) => tool.name === 'github_publish');
const githubStatusTools = githubPublishTools.filter((tool) => tool.name !== 'github_publish');

/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;


/**
 * Tools of the enabled opt-in groups, each tagged with its category. With the default environment the list is empty.
 * Each group step adds one row, for example:
 *   ...(groupOn(TOOL_CATEGORIES.SQLITE, env) ? tagCategory(sqliteTools, TOOL_CATEGORIES.SQLITE) : []),
 */
export function buildOptInTools(env: OptInEnv = process.env): ToolDef[] {
  return [
    ...(isToolGroupEnabled(TOOL_CATEGORIES.PATH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([ocPathTool] as unknown as ToolDef[], TOOL_CATEGORIES.PATH)
      : []),
    ...(groupOn(TOOL_CATEGORIES.CHANNELS, env) ? tagCategory(roomTools, TOOL_CATEGORIES.CHANNELS) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GEOIP, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([ipLookupTool as unknown as ToolDef], TOOL_CATEGORIES.GEOIP)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEMORY_DIRECTIVES, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? [{ ...(projectMemoryRemoveDirectiveTool as unknown as ToolDef), category: TOOL_CATEGORIES.MEMORY_DIRECTIVES }]
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.TELEGRAM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(telegramTools, TOOL_CATEGORIES.TELEGRAM)
      : []),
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
      ? tagCategory([...githubTools, ...githubStatusTools] as unknown as ToolDef[], TOOL_CATEGORIES.GITHUB)
      : []),
    // Writes are a group of their own, off unless named: enabling the read group does not ship merge, close or edit.
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GITHUB_WRITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(githubWriteTools as unknown as ToolDef[], TOOL_CATEGORIES.GITHUB_WRITE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SSH_FILES, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sshFileTools as unknown as ToolDef[], TOOL_CATEGORIES.SSH_FILES)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GITLAB, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(gitlabTools as unknown as ToolDef[], TOOL_CATEGORIES.GITLAB)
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
    ...(isToolGroupEnabled(TOOL_CATEGORIES.CONFLICT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(conflictTools as unknown as ToolDef[], TOOL_CATEGORIES.CONFLICT)
      : []),
    ...(groupOn(TOOL_CATEGORIES.HOMEASSISTANT, env)
      ? tagCategory(homeassistantTools, TOOL_CATEGORIES.HOMEASSISTANT)
      : []),
    ...(groupOn(TOOL_CATEGORIES.VOICE, env) ? tagCategory(voiceTools, TOOL_CATEGORIES.VOICE) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.JQ, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(jqTools, TOOL_CATEGORIES.JQ) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.IMAGE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(imageTools, TOOL_CATEGORIES.IMAGE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.OFFLOAD, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(offloadTools, TOOL_CATEGORIES.OFFLOAD) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.VISION, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(visionTools, TOOL_CATEGORIES.VISION) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.TTS, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(ttsTools, TOOL_CATEGORIES.TTS)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MUSIC, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(musicTools, TOOL_CATEGORIES.MUSIC)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEDIA, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(mediaToolsFor(env), TOOL_CATEGORIES.MEDIA)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.CODE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(codeIndexTools as unknown as ToolDef[], TOOL_CATEGORIES.CODE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.REMOTE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(remoteTools as unknown as ToolDef[], TOOL_CATEGORIES.REMOTE)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(memTools as unknown as ToolDef[], TOOL_CATEGORIES.MEM) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.COMPRESS, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? compressGroupTools(env) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SANDBOX_RUN, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sandboxTools as unknown as ToolDef[], TOOL_CATEGORIES.SANDBOX_RUN) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.INFO, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([omcInfoTool], TOOL_CATEGORIES.INFO)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.REVIEW, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([reportFindingsTool as unknown as ToolDef], TOOL_CATEGORIES.REVIEW)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SECRETS, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(secretTools as unknown as ToolDef[], TOOL_CATEGORIES.SECRETS) : []),
    ...(groupOn(TOOL_CATEGORIES.A2A, env) ? tagCategory(a2aTools, TOOL_CATEGORIES.A2A) : []),
    // The media group is not named in OMC_ENABLE_TOOLS: its tool follows the media switch of the prompt hook.
    ...(env.OMC_MEDIA_UNDERSTANDING === '1' ? tagCategory([mediaFrameTool], TOOL_CATEGORIES.MEDIA) : []),
    // media_read also sends the audio to the speech recognizer, so it needs the speech switch as well.
    ...(env.OMC_MEDIA_UNDERSTANDING === '1' && env.OMC_MEDIA_VIDEO_SPEECH === '1'
      ? tagCategory([mediaReadTool], TOOL_CATEGORIES.MEDIA) : []),
    ...(groupOn(TOOL_CATEGORIES.MEETINGS, env)
      ? tagCategory(meetingsTools as unknown as ToolDef[], TOOL_CATEGORIES.MEETINGS)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.TEST_REPORT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(testReportTools, TOOL_CATEGORIES.TEST_REPORT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.WEB, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(buildWebSearchTools(env), TOOL_CATEGORIES.WEB) : []),
  ];
}

/**
 * Tools of the default-on groups (DEFAULT_ON_GROUPS): registered unless OMC_DISABLE_TOOLS names the group, with no
 * OMC_ENABLE_TOOLS name needed. Kept apart from buildOptInTools, so buildOptInTools lists only the groups that are enabled by name.
 * Full registries (buildAllTools, the SDK aggregate in tools/index.ts) add this list next to buildOptInTools.
 */
export function buildDefaultOnTools(env: OptInEnv = process.env): ToolDef[] {
  return [
    ...(isToolGroupEnabled(TOOL_CATEGORIES.DOCUMENT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(documentTools as unknown as ToolDef[], TOOL_CATEGORIES.DOCUMENT)
      : []),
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

/**
 * Named in OMC_ENABLE_TOOLS and not disabled. The acp group also needs the ACP switch OMC_ACP=1; the meetings group needs OMC_MEETINGS=1.
 * The voice group needs the voice switch OMC_VOICE_CALL=1. The homeassistant group is also switched on by OMC_HOMEASSISTANT=1.
 */
function groupOn(group: string, env: OptInEnv = process.env): boolean {
  const enableList =
    group === TOOL_CATEGORIES.HOMEASSISTANT && env.OMC_HOMEASSISTANT === '1'
      ? `${env.OMC_ENABLE_TOOLS ?? ''},${group}`
      : env.OMC_ENABLE_TOOLS;
  if (!isToolGroupEnabled(group, enableList, env.OMC_DISABLE_TOOLS)) return false;
  if (group === TOOL_CATEGORIES.ACP) return isAcpEnabled(env);
  if (group === TOOL_CATEGORIES.MEETINGS) return env.OMC_MEETINGS === '1';
  if (group === TOOL_CATEGORIES.VOICE) return voiceCallEnabled(env);
  return true;
}

// The compress group: ctx_compress, ctx_stats (left out by OMC_COMPRESS_STATS=off) and output_fetch, which reads the originals back
// by their hash. output_fetch keeps the output category, and it is left out when OMC_OUTPUT_INDEX=1 or the sandbox-run group
// already registers it.
function compressGroupTools(env: NodeJS.ProcessEnv): ToolDef[] {
  const compressTools = createCompressTools().filter((tool) => env.OMC_COMPRESS_STATS !== 'off' || tool.name !== 'ctx_stats');
  return [
    ...tagCategory(compressTools, TOOL_CATEGORIES.COMPRESS),
    ...(outputToolsEnabled(env) ? [] : tagCategory([outputFetchTool()], TOOL_CATEGORIES.OUTPUT)),
  ] as unknown as ToolDef[];
}

/** One sentence of the memory instruction. It is sent only when every tool it names is in the exposed list. */
interface MemoryClause {
  readonly tools: readonly string[];
  readonly text: string;
}

// The memory write rule, shortened to the tools an MCP server can expose. A clause that names a tool is left out when the tool is not exposed.
const MEMORY_CLAUSES: readonly MemoryClause[] = [
  {
    tools: ['recall_search'],
    text: 'Before a task that depends on earlier decisions, notes or preferences of the user, search them with recall_search.',
  },
  {
    tools: ['memory_save'],
    text: 'Save with memory_save only when the user asks you to remember something. A preference of the user, or a fact about a machine or a tool, is saved with scope "global".',
  },
  {
    tools: ['memory_save'],
    text: 'At the end of a task, propose saving its important findings with memory_save, and save them only when the user agrees.',
  },
  {
    tools: ['memory_save'],
    text: 'When memory_save reports approved: false, tell the user how to approve the entry. Never copy one fact to a second place, and never edit files under .omc by hand.',
  },
  {
    tools: ['notepad_write_working', 'memory_save'],
    text: 'The state of the current work goes to notepad_write_working, not to memory_save.',
  },
  {
    tools: ['project_memory_add_directive'],
    text: 'A rule with an expiry or a priority goes to project_memory_add_directive.',
  },
];

/**
 * The memory clauses that apply. Empty unless the memory switch (OMC_MEMORY=1) is on, so without it the server says nothing
 * about memory, and with it a clause appears only when the tools it names are in `tools`.
 */
function memoryInstructionLines(tools: ToolDef[], env: OptInEnv): string[] {
  if (memorySwitch('memory', env) !== true) return [];
  const names = new Set(tools.map((tool) => tool.name));
  return MEMORY_CLAUSES.filter((clause) => clause.tools.every((name) => names.has(name))).map((clause) => clause.text);
}

/**
 * Server instructions: one index line that names each opt-in group with a registered tool, in OPT_IN_GROUPS order, then
 * the memory clauses that apply (see memoryInstructionLines). `tools` is the list the server exposes (after OMC_DISABLE_TOOLS):
 * every registration gate has already decided what is in it, so a group is listed only when the list holds one of its tools.
 * undefined when neither part applies, so the default server sends no instructions.
 */
export function optInInstructions(tools: ToolDef[], env: OptInEnv = process.env): string | undefined {
  if (!Array.isArray(tools)) {
    throw new TypeError(`optInInstructions(tools) takes the exposed tool list (ToolDef[]), got ${typeof tools}`);
  }
  const groups = OPT_IN_GROUPS.filter((group) => tools.some((tool) => tool.category === group));
  const lines = [
    ...(groups.length > 0 ? [`Opt-in tool groups on: ${groups.join(', ')}`] : []),
    ...memoryInstructionLines(tools, env),
  ];
  return lines.length > 0 ? lines.join('\n') : undefined;
}
