/**
 * Tools of the opt-in groups (OMC_ENABLE_TOOLS). A group is off by default: its tools are registered only when the
 * group is named in OMC_ENABLE_TOOLS and not named in OMC_DISABLE_TOOLS. Each group adds one row to buildOptInTools.
 */

import type { ToolDef } from '../mcp/tool-registry.js';
import { tagCategory } from '../mcp/disable-tools.js';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { OPT_IN_GROUPS, isToolGroupEnabled } from '../../scripts/lib/tool-groups.mjs';
import { hindsightTools } from './hindsight-tools.js';
import { codegraphTool } from './codegraph-tools.js';
import { createRenderMermaidTool } from './mermaid-tools.js';
import { isAcpEnabled } from '../acp/config.js';
import { voiceCallEnabled } from '../voice/calls/config.js';
import { acpTools } from './acp-tools.js';
import { archiveTools } from './archive-tools.js';
import { binaryTools } from './binary/tools.js';
import { githubTools } from './github-tools.js';
import { researchLedgerTool } from './research-ledger-tools.js';
import { memTools } from './mem-tools.js';
import { sandboxTools } from './sandbox/sandbox-tools.js';
import { sqliteTools } from './sqlite-tools.js';
import { telegramTools } from './telegram-tools.js';
import { sshTools } from './ssh-tools.js';
import { projectMemoryRemoveDirectiveTool } from './memory-tools.js';
import { sandboxTools as worktreeSandboxTools } from './sandbox-tools.js';
import { effectTools } from './effect-tools.js';
import { artifactTools } from './artifact-tools.js';
import { artifactProviders } from './artifact/providers.js';
import { conflictTools } from './conflict-tools.js';
import { homeassistantTools } from './homeassistant-tools.js';
import { voiceTools } from './voice-call-tools.js';
import { roomTools } from './room-tools.js';

/** The environment the registry reads: passed in, so tests do not change process.env. */
export type OptInEnv = Record<string, string | undefined>;

/**
 * One short line per opt-in group, shown in the server instructions while the group is enabled. The lines are
 * kept short because all of them together must stay within the 1000-byte budget (mcp/__tests__/enable-tools.test.ts).
 */
const GROUP_INSTRUCTIONS: Record<string, string> = {
  [TOOL_CATEGORIES.SQLITE]: 'sqlite: sqlite_read reads SQLite, read-only.',
  [TOOL_CATEGORIES.MERMAID]: 'mermaid: render_mermaid renders Mermaid diagrams to text.',
  [TOOL_CATEGORIES.ARCHIVE]: 'archive: archive_read lists and reads zip, tar, tar.gz.',
  [TOOL_CATEGORIES.CONFLICT]: 'conflict: conflict_list, conflict_resolve for merges.',
  [TOOL_CATEGORIES.GITHUB]: 'github: github_view shows issues, pull requests, diffs.',
  [TOOL_CATEGORIES.TELEGRAM]: 'telegram: telegram_send_file sends a project file.',
  [TOOL_CATEGORIES.CODEGRAPH]: 'codegraph: codegraph queries the code index.',
  [TOOL_CATEGORIES.HINDSIGHT]: 'hindsight: hindsight_recall, _retain and _reflect.',
  [TOOL_CATEGORIES.RESEARCH]: 'research: research_ledger.',
  [TOOL_CATEGORIES.SSH]: 'ssh: ssh_exec runs a command on a registered host.',
  [TOOL_CATEGORIES.IMAGE]: 'image: generate_image creates and edits images.',
  [TOOL_CATEGORIES.ACP]: 'acp: acp_run prompts an external agent.',
  [TOOL_CATEGORIES.BINARY]: 'binary: binary_open analyzes a binary in Ghidra.',
  [TOOL_CATEGORIES.MEMORY_DIRECTIVES]: 'memory-directives: project_memory_remove_directive.',
  [TOOL_CATEGORIES.SANDBOX]: 'sandbox: sandbox_run, _batch, _snapshot, _fork; store_add.',
  [TOOL_CATEGORIES.EFFECT]: 'effect: effect_commit sends a protected effect.',
  [TOOL_CATEGORIES.ARTIFACT]: 'artifact: artifact_publish, _list, _delete.',
  [TOOL_CATEGORIES.HOMEASSISTANT]: 'homeassistant: ha_get_state, ha_call_service.',
  [TOOL_CATEGORIES.VOICE]: 'voice: voice_call phones the owner; untrusted.',
  [TOOL_CATEGORIES.MEM]: 'mem: mem_search, _timeline, _get.',
  [TOOL_CATEGORIES.CHANNELS]: 'channels: room_events, room_send.',
};

/**
 * Tools of the enabled opt-in groups, each tagged with its category. With the default environment the list is empty.
 * Each group adds one row, for example:
 *   ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
 *     ? tagCategory(sqliteTools, TOOL_CATEGORIES.SQLITE) : []),
 */
export function buildOptInTools(env: NodeJS.ProcessEnv = process.env): ToolDef[] {
  return [
    ...(isToolGroupEnabled(TOOL_CATEGORIES.HINDSIGHT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(hindsightTools, TOOL_CATEGORIES.HINDSIGHT)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.RESEARCH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory([researchLedgerTool as unknown as ToolDef], TOOL_CATEGORIES.RESEARCH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SQLITE, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sqliteTools as unknown as ToolDef[], TOOL_CATEGORIES.SQLITE)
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
    ...(isToolGroupEnabled(TOOL_CATEGORIES.GITHUB, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(githubTools as unknown as ToolDef[], TOOL_CATEGORIES.GITHUB)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.TELEGRAM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(telegramTools, TOOL_CATEGORIES.TELEGRAM)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SSH, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sshTools as unknown as ToolDef[], TOOL_CATEGORIES.SSH)
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEMORY_DIRECTIVES, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? [{ ...(projectMemoryRemoveDirectiveTool as unknown as ToolDef), category: TOOL_CATEGORIES.MEMORY_DIRECTIVES }]
      : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SANDBOX, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(worktreeSandboxTools as unknown as ToolDef[], TOOL_CATEGORIES.SANDBOX) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.EFFECT, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? (tagCategory(effectTools, TOOL_CATEGORIES.EFFECT) as ToolDef[]) : []),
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
    ...(isToolGroupEnabled(TOOL_CATEGORIES.MEM, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(memTools as unknown as ToolDef[], TOOL_CATEGORIES.MEM) : []),
    ...(isToolGroupEnabled(TOOL_CATEGORIES.SANDBOX, env.OMC_ENABLE_TOOLS, env.OMC_DISABLE_TOOLS)
      ? tagCategory(sandboxTools as unknown as ToolDef[], TOOL_CATEGORIES.SANDBOX) : []),
    ...(groupOn(TOOL_CATEGORIES.CHANNELS, env) ? tagCategory(roomTools, TOOL_CATEGORIES.CHANNELS) : []),
  ];
}

/**
 * Named in OMC_ENABLE_TOOLS and not disabled; the acp group also needs the ACP switch OMC_ACP=1, and the voice group the
 * voice switch OMC_VOICE_CALL=1. The homeassistant group is also switched on by OMC_HOMEASSISTANT=1.
 */
function groupOn(group: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const enableList =
    group === TOOL_CATEGORIES.HOMEASSISTANT && env.OMC_HOMEASSISTANT === '1'
      ? `${env.OMC_ENABLE_TOOLS ?? ''},${group}`
      : env.OMC_ENABLE_TOOLS;
  if (!isToolGroupEnabled(group, enableList, env.OMC_DISABLE_TOOLS)) return false;
  if (group === TOOL_CATEGORIES.ACP) return isAcpEnabled(env);
  if (group === TOOL_CATEGORIES.VOICE) return voiceCallEnabled(env);
  return true;
}

/**
 * Server instructions for the enabled opt-in groups: one line per enabled group, in OPT_IN_GROUPS order.
 * undefined when no opt-in group is enabled, so the default server sends no instructions.
 */
export function optInInstructions(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const lines = OPT_IN_GROUPS.filter((group) => groupOn(group, env)).map((group) => GROUP_INSTRUCTIONS[group]);
  return lines.length > 0 ? lines.join('\n') : undefined;
}
