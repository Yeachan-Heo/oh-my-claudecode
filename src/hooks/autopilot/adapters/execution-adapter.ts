/**
 * EXECUTION Stage Adapter
 *
 * Wraps team-based and solo execution into the pipeline stage adapter interface.
 *
 * When execution='team', delegates to the /team orchestrator for multi-worker execution.
 * When execution='solo', uses direct executor agents in the current session.
 */

import type {
  PipelineStageAdapter,
  PipelineConfig,
  PipelineContext,
} from "../pipeline-types.js";
import { resolveAutopilotPlanPath } from "../../../config/plan-output.js";
import { registerTeamCustomProviders } from "../../../config/loader.js";
import { loadPlanOutputConfig } from "../plan-config.js";
import { isBuiltinAgentType, isKnownProvider } from "../../../team/providers.js";

export const EXECUTION_COMPLETION_SIGNAL = "PIPELINE_EXECUTION_COMPLETE";

/** Every launchable provider except Claude, which runs as the lead session rather than a CLI team worker. */
function isCliTeamAgentType(agentType: string): boolean {
  return agentType !== "claude" && isKnownProvider(agentType);
}

function uniqueRequestedAgentTypes(
  agentTypes: readonly string[] | undefined,
): string[] {
  return [...new Set((agentTypes ?? []).filter(Boolean))];
}

/**
 * The Stop hook runs in a process that never loaded the config, so its custom-provider registry is empty there.
 * With the switch on and a custom provider among the team's agent types, register the providers of the team directory.
 * A broken `team.customProviders` entry must not stop the hook: it logs one line. The custom agent types that stay
 * unregistered are returned whether registration failed or succeeded (a missing user file registers an empty section),
 * so the prompt names them as unavailable instead of falling back to the implicit team.
 */
function registerStageCustomProviders(agentTypes: readonly string[], directory: string): string[] {
  if (process.env.OMC_TEAM_CUSTOM_PROVIDERS !== "1") return [];
  if (agentTypes.every((agentType) => isBuiltinAgentType(agentType))) return [];
  try {
    registerTeamCustomProviders(directory);
  } catch (error) {
    console.warn(`[OMC] autopilot execution: team.customProviders not registered: ${(error as Error).message}`);
  }
  return agentTypes.filter((agentType) => !isKnownProvider(agentType));
}

function hasCliTeamAgentTypes(agentTypes: readonly string[]): boolean {
  return agentTypes.some((agentType) => isCliTeamAgentType(agentType));
}

function formatCliTeamAgentSpec(agentTypes: readonly string[]): string {
  const cliTypes = agentTypes.filter((agentType) =>
    isCliTeamAgentType(agentType),
  );
  const preferred = cliTypes.length > 0 ? cliTypes[0] : "cursor";
  return `1:${preferred}`;
}

function getCliTeamRuntimeGuidance(
  agentTypes: readonly string[],
  planPath: string,
): string {
  const requested = agentTypes.join(", ");
  const agentSpec = formatCliTeamAgentSpec(agentTypes);
  const cursorGuidance = agentTypes.includes("cursor")
    ? `

### Cursor Availability

Before launching Cursor workers, verify \`cursor-agent\` is installed and authenticated. If it is unavailable, stop and report: install/authenticate \`cursor-agent\` for Cursor worker support. Do not silently fall back to Claude-only execution in a way that hides the missing Cursor dependency.`
    : "";

  return `### CLI Team Runtime Required

Configured autopilot team worker types include CLI-backed workers: ${requested}. For executor-style implementation work, use the tmux CLI team runtime instead of in-process Claude-only Task subagents.

Launch them from the lead session:

\`\`\`sh
omc team ${agentSpec} "<implementation task from ${planPath}>"
\`\`\`

Requested worker types: ${requested}. CLI workers may receive their assigned team roles, including reviewer-style roles. The roles \`critic\`, \`code-reviewer\`, \`security-reviewer\`, and \`test-engineer\` use the structured verdict-output contract, with the team leader owning the terminal task transition. Final approval remains a lead-session responsibility.${cursorGuidance}`;
}

export const executionAdapter: PipelineStageAdapter = {
  id: "execution",
  name: "Execution",
  completionSignal: EXECUTION_COMPLETION_SIGNAL,

  shouldSkip(_config: PipelineConfig): boolean {
    // Execution stage is never skipped - it's the core of the pipeline
    return false;
  },

  getPrompt(context: PipelineContext): string {
    const planPath =
      context.planPath || resolveAutopilotPlanPath(loadPlanOutputConfig(context.directory));
    const isTeam = context.config.execution === "team";
    const configuredAgentTypes = uniqueRequestedAgentTypes(
      context.config.team?.agentTypes,
    );
    const unavailableAgentTypes = registerStageCustomProviders(
      configuredAgentTypes,
      context.directory,
    );
    const requestedAgentTypes = configuredAgentTypes.filter(
      (agentType) => !unavailableAgentTypes.includes(agentType),
    );
    const useCliTeamRuntime =
      isTeam && hasCliTeamAgentTypes(requestedAgentTypes);

    if (isTeam) {
      const unavailableNote =
        unavailableAgentTypes.length > 0
          ? `\n\n### Unavailable Worker Types\n\n${unavailableAgentTypes.join(", ")}: the team.customProviders section could not be registered, or it has no entry for these providers, so these workers are not launched. Do not launch them.`
          : "";
      const teamRuntimeGuidance = useCliTeamRuntime
        ? getCliTeamRuntimeGuidance(requestedAgentTypes, planPath)
        : `Use Claude Code's implicit agent team to execute tasks in parallel:`;
      return `## PIPELINE STAGE: EXECUTION (Team Mode)

Execute the implementation plan using multi-worker team execution.

### Setup

Read the implementation plan at: \`${planPath}\`

### Team Execution

${teamRuntimeGuidance}${unavailableNote}

${useCliTeamRuntime ? `1. **Launch CLI executor workers** with \`omc team\` using the requested agent types.
2. **Decompose executor-style implementation tasks** from the implementation plan and pass them to CLI workers.
3. **Monitor tmux/team output** and integrate completed implementation changes.
4. **Keep review/critic/security/verdict work native**; do not assign those roles to Cursor/CLI workers.
5. **Coordinate** dependencies between tasks.` : `1. **Use the implicit team** provided by Claude Code when \`CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1\` is enabled; do not call removed \`TeamCreate\`/\`TeamDelete\` tools.
2. **Track work in TodoWrite or the active task list** from the implementation plan.
3. **Spawn executor teammates directly** with the Agent/Task tool using distinct \`name\` values (for example, \`name="worker-1"\`). Do not rely on \`team_name\`; Claude Code 2.1.178+ accepts it only as ignored legacy metadata.
4. **Monitor progress** as teammates complete tasks.
5. **Coordinate** dependencies between tasks.`}

### Output Contract

Every teammate response must stay concise: return ONLY a short execution summary under 100 words covering what changed, files touched, verification status, and blockers. Store bulky logs/details in files or artifacts and reference them briefly.

### Agent Selection

${useCliTeamRuntime ? `Use the requested CLI worker spec for assigned implementation or reviewer tasks. For \`critic\`, \`code-reviewer\`, \`security-reviewer\`, and \`test-engineer\` work, require the structured verdict output and let the leader perform the terminal transition; do not assign final approval to a worker.` : `Match agent types to task complexity:
- Simple tasks (single file, config): \`executor\` with \`model="haiku"\`
- Standard implementation: \`executor\` with \`model="sonnet"\`
- Complex work (architecture, refactoring): \`executor\` with \`model="opus"\`
- Build issues: \`debugger\` with \`model="sonnet"\`
- Test creation: \`test-engineer\` with \`model="sonnet"\`
- UI work: \`designer\` with \`model="sonnet"\``}

### Progress Tracking

Track progress through the task list:
- Mark tasks \`in_progress\` when starting
- Mark tasks \`completed\` when verified
- Add discovered tasks as they emerge

### Completion

When ALL tasks from the plan are implemented:

Signal: ${EXECUTION_COMPLETION_SIGNAL}
`;
    }

    // Solo execution mode
    return `## PIPELINE STAGE: EXECUTION (Solo Mode)

Execute the implementation plan using single-session execution.

### Setup

Read the implementation plan at: \`${planPath}\`

### Solo Execution

Execute tasks sequentially (or with limited parallelism via background agents):

1. Read and understand each task from the plan
2. Execute tasks in dependency order
3. Use executor agents for independent tasks that can run in parallel
4. Track progress in the TODO list

### Output Contract

Every spawned executor response must return ONLY a short execution summary under 100 words covering what changed, files touched, verification status, and blockers. Store bulky logs/details in files or artifacts and reference them briefly.

### Agent Spawning

\`\`\`
// For simple tasks (single file, straightforward logic)
Task(subagent_type="oh-my-claudecode:executor", model="haiku", prompt="...")

// For standard implementation (feature, multiple methods)
Task(subagent_type="oh-my-claudecode:executor", model="sonnet", prompt="...")

// For complex work (architecture, debugging, refactoring)
Task(subagent_type="oh-my-claudecode:executor", model="opus", prompt="...")
\`\`\`

### Progress Tracking

Update TODO list as tasks complete:
- Mark task \`in_progress\` when starting
- Mark task \`completed\` when done
- Add new tasks if discovered during implementation

### Completion

When ALL tasks from the plan are implemented:

Signal: ${EXECUTION_COMPLETION_SIGNAL}
`;
  },
};
