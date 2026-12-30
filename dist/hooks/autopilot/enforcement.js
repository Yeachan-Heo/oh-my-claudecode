/**
 * Autopilot Enforcement & Signal Detection
 *
 * Parallel to ralph-loop enforcement - intercepts stops and continues
 * until phase completion signals are detected.
 *
 * Also handles signal detection in session transcripts.
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { getClaudeConfigDir } from "../../utils/config-dir.js";
import { getHardMaxIterations } from "../../lib/security-config.js";
import { validateSessionId } from "../../lib/worktree-paths.js";
import { resolveAutopilotPlanPath, resolveOpenQuestionsPlanPath, } from "../../config/plan-output.js";
import { loadPlanOutputConfig } from "./plan-config.js";
import { readAutopilotState, writeAutopilotState, updateAutopilotStateIfExact, transitionPhase, transitionRalphToUltraQA, transitionUltraQAToValidation, transitionToComplete, } from "./state.js";
import { getPhasePrompt } from "./prompts.js";
import { readLastToolError, getToolErrorRetryGuidance, } from "../persistent-mode/index.js";
import { readPipelineTracking, hasPipelineTracking, getCurrentStageAdapter, getCurrentCompletionSignal, advanceStage, incrementStageIteration, generateTransitionPrompt, formatPipelineHUD, } from "./pipeline.js";
import { DEFAULT_PIPELINE_CONFIG } from "./pipeline-types.js";
import { formatAutopilotRuntimeInsight } from "./runtime-insight.js";
import { namedWorkflowRuntimeSupported, prepareNamedWorkflowAdvance, refreshNamedWorkflowBoundaryForCommit, takeNamedWorkflowTranscriptFailure, validateNamedWorkflowState, validateNamedWorkflowStateStructure, } from "./named-workflow-resume-validator.js";
// ============================================================================
// SIGNAL DETECTION
// ============================================================================
/**
 * Signal patterns - each signal can appear in transcript
 */
const SIGNAL_PATTERNS = {
    EXPANSION_COMPLETE: /EXPANSION_COMPLETE/i,
    PLANNING_COMPLETE: /PLANNING_COMPLETE/i,
    EXECUTION_COMPLETE: /EXECUTION_COMPLETE/i,
    QA_COMPLETE: /QA_COMPLETE/i,
    VALIDATION_COMPLETE: /VALIDATION_COMPLETE/i,
    AUTOPILOT_COMPLETE: /AUTOPILOT_COMPLETE/i,
    TRANSITION_TO_QA: /TRANSITION_TO_QA/i,
    TRANSITION_TO_VALIDATION: /TRANSITION_TO_VALIDATION/i,
};
/**
 * Session ids are joined into transcript paths, so reject anything that
 * could leave the sessions/transcripts directories.
 */
function isSafeSessionId(sessionId) {
    try {
        validateSessionId(sessionId);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Remove the prompt blocks this hook injects. They name every completion
 * signal, so a transcript that contains them would match a signal that was
 * never emitted.
 */
function stripInjectedPromptBlocks(content) {
    return content.replace(/<autopilot-(?:pipeline-)?(continuation|transition)>[\s\S]*?<\/autopilot-(?:pipeline-)?\1>/g, "");
}
/**
 * Detect a specific signal in the session transcript
 */
export function detectSignal(sessionId, signal) {
    if (!isSafeSessionId(sessionId))
        return false;
    const claudeDir = getClaudeConfigDir();
    const possiblePaths = [
        join(claudeDir, "sessions", sessionId, "transcript.md"),
        join(claudeDir, "sessions", sessionId, "messages.json"),
        join(claudeDir, "transcripts", `${sessionId}.md`),
    ];
    const pattern = SIGNAL_PATTERNS[signal];
    if (!pattern)
        return false;
    for (const transcriptPath of possiblePaths) {
        if (existsSync(transcriptPath)) {
            try {
                const content = stripInjectedPromptBlocks(readFileSync(transcriptPath, "utf-8"));
                if (pattern.test(content)) {
                    return true;
                }
            }
            catch {
                continue;
            }
        }
    }
    return false;
}
/**
 * Get the expected signal for the current phase
 */
export function getExpectedSignalForPhase(phase) {
    switch (phase) {
        case "expansion":
            return "EXPANSION_COMPLETE";
        case "planning":
            return "PLANNING_COMPLETE";
        case "execution":
            return "EXECUTION_COMPLETE";
        case "qa":
            return "QA_COMPLETE";
        case "validation":
            return "VALIDATION_COMPLETE";
        default:
            return null;
    }
}
/**
 * Detect any autopilot signal in transcript (for phase advancement)
 */
export function detectAnySignal(sessionId) {
    for (const signal of Object.keys(SIGNAL_PATTERNS)) {
        if (detectSignal(sessionId, signal)) {
            return signal;
        }
    }
    return null;
}
// ============================================================================
// ENFORCEMENT
// ============================================================================
function hasNamedWorkflowMarkers(state) {
    return Boolean(state &&
        typeof state === "object" &&
        ["workflow", "workflowRunId", "pipelineTracking"].some((marker) => Object.prototype.hasOwnProperty.call(state, marker)));
}
const AWAITING_CONFIRMATION_TTL_MS = 2 * 60 * 1000;
function isAwaitingConfirmation(state) {
    if (!state || typeof state !== "object") {
        return false;
    }
    const stateRecord = state;
    if (stateRecord.awaiting_confirmation !== true) {
        return false;
    }
    const setAt = (typeof stateRecord.awaiting_confirmation_set_at === "string" &&
        stateRecord.awaiting_confirmation_set_at) ||
        (typeof stateRecord.started_at === "string" && stateRecord.started_at) ||
        null;
    if (!setAt) {
        return false;
    }
    const setAtMs = new Date(setAt).getTime();
    if (!Number.isFinite(setAtMs)) {
        return false;
    }
    return Date.now() - setAtMs < AWAITING_CONFIRMATION_TTL_MS;
}
// Same condition as isAutopilotPaused in scripts/persistent-mode.mjs: a string that Date.parse reads.
// Missing, null or unparsable means not paused.
function isAutopilotPaused(state) {
    return typeof state.paused_at === "string" && !Number.isNaN(Date.parse(state.paused_at));
}
// keyword-detector persists this in place of a prompt that was only a pasted
// system echo; a state carrying it has no user request to resume (#4250).
export const PASTED_ECHO_PROMPT_SENTINEL = "(prompt omitted: pasted system echo)";
function isOrphanedRoutingEchoState(state) {
    const phase = typeof state.phase === "string" ? state.phase.trim().toLowerCase() : "";
    if (phase && phase !== "unspecified")
        return false;
    const stateRecord = state;
    const promptText = [
        stateRecord.originalIdea,
        stateRecord.original_idea,
        stateRecord.original_prompt,
        stateRecord.prompt,
        stateRecord.task_description,
    ]
        .filter((value) => typeof value === "string")
        .join("\n")
        .trim();
    return (/^\[MAGIC KEYWORDS?(?: DETECTED)?:\s*AUTOPILOT\s*\]\s*$/i.test(promptText) ||
        promptText === PASTED_ECHO_PROMPT_SENTINEL);
}
/**
 * Get the next phase after current phase
 */
function getNextPhase(current) {
    switch (current) {
        case "expansion":
            return "planning";
        case "planning":
            return "execution";
        case "execution":
            return "qa";
        case "qa":
            return "validation";
        case "validation":
            return "complete";
        default:
            return null;
    }
}
/**
 * Check autopilot state and determine if it should continue
 * This is the main enforcement function called by persistent-mode hook
 */
export async function checkAutopilot(sessionId, directory) {
    const workingDir = directory || process.cwd();
    const state = readAutopilotState(workingDir, sessionId);
    if (!state) {
        return null;
    }
    // Strict session isolation: only process state for matching session
    if (state.session_id !== sessionId) {
        return null;
    }
    // A paused run releases the Stop before any integrity check, counter or write below.
    if (isAutopilotPaused(state)) {
        return null;
    }
    const hasNamedMarkers = hasNamedWorkflowMarkers(state);
    if (hasNamedMarkers && !validateNamedWorkflowStateStructure(state, sessionId)) {
        return {
            shouldBlock: false,
            message: "workflow_descriptor_integrity_failed",
            phase: state.phase,
        };
    }
    if (!state.active) {
        return null;
    }
    if (hasNamedMarkers && !namedWorkflowRuntimeSupported()) {
        return {
            shouldBlock: false,
            message: "[AUTOPILOT NAMED WORKFLOW UNSUPPORTED] Named workflow enforcement requires Linux with flock. State was left unchanged; use /cancel to safely stop this workflow.",
            phase: state.phase,
        };
    }
    if (hasNamedMarkers) {
        const validated = validateNamedWorkflowState(state, sessionId);
        if (!validated) {
            const transcriptFailure = takeNamedWorkflowTranscriptFailure(sessionId);
            return {
                shouldBlock: transcriptFailure === "workflow_transcript_record_too_large",
                message: transcriptFailure === "workflow_transcript_record_too_large"
                    ? "[AUTOPILOT WORKFLOW] workflow_transcript_record_too_large. Run /cancel and re-invoke the workflow."
                    : "workflow_descriptor_integrity_failed",
                phase: state.phase,
            };
        }
        const advanced = prepareNamedWorkflowAdvance(state, sessionId);
        if (advanced) {
            const committed = updateAutopilotStateIfExact(workingDir, state, advanced.updated, sessionId, (current) => Boolean(validateNamedWorkflowState(current, sessionId)) &&
                refreshNamedWorkflowBoundaryForCommit(advanced));
            if (!committed) {
                const transcriptFailure = takeNamedWorkflowTranscriptFailure(sessionId);
                return {
                    shouldBlock: transcriptFailure === "workflow_transcript_record_too_large",
                    message: transcriptFailure === "workflow_transcript_record_too_large"
                        ? "[AUTOPILOT WORKFLOW] workflow_transcript_record_too_large. Run /cancel and re-invoke the workflow."
                        : "workflow_descriptor_integrity_failed",
                    phase: state.phase,
                };
            }
            if (!committed.active || committed.phase === "complete") {
                return {
                    shouldBlock: false,
                    message: "[AUTOPILOT COMPLETE] All pipeline stages finished successfully!",
                    phase: "complete",
                };
            }
            return generateNamedWorkflowPrompt(committed, workingDir, sessionId);
        }
        if (takeNamedWorkflowTranscriptFailure(sessionId) === "workflow_transcript_record_too_large") {
            return {
                shouldBlock: true,
                message: "[AUTOPILOT WORKFLOW] workflow_transcript_record_too_large. Run /cancel and re-invoke the workflow.",
                phase: state.phase,
            };
        }
        return generateNamedWorkflowPrompt(state, workingDir, sessionId);
    }
    function generateNamedWorkflowPrompt(state, directory, sessionId) {
        const validated = validateNamedWorkflowState(state, sessionId);
        const adapter = validated && getCurrentStageAdapter(validated.tracking);
        if (!validated || !adapter) {
            return {
                shouldBlock: false,
                message: "workflow_descriptor_integrity_failed",
                phase: state.phase,
            };
        }
        return {
            shouldBlock: true,
            message: adapter.getPrompt({
                idea: validated.task,
                directory: state.project_path || directory,
                sessionId,
                config: DEFAULT_PIPELINE_CONFIG,
            }),
            phase: state.phase,
        };
    }
    if (isAwaitingConfirmation(state)) {
        return null;
    }
    if (isOrphanedRoutingEchoState(state)) {
        return null;
    }
    // Check hard max iterations (global security limit)
    const hardMax = getHardMaxIterations();
    if (hardMax > 0 && state.iteration >= hardMax) {
        transitionPhase(workingDir, "failed", sessionId);
        return {
            shouldBlock: false,
            message: `[AUTOPILOT STOPPED] Hard max iterations (${hardMax}) reached. Security limit enforced.`,
            phase: "failed",
        };
    }
    // Check max iterations (safety limit)
    if (state.iteration >= state.max_iterations) {
        transitionPhase(workingDir, "failed", sessionId);
        return {
            shouldBlock: false,
            message: `[AUTOPILOT STOPPED] Max iterations (${state.max_iterations}) reached. Consider reviewing progress.`,
            phase: "failed",
        };
    }
    // Check for completion
    if (state.phase === "complete") {
        return {
            shouldBlock: false,
            message: `[AUTOPILOT COMPLETE] All phases finished successfully!`,
            phase: "complete",
        };
    }
    if (state.phase === "failed") {
        return {
            shouldBlock: false,
            message: `[AUTOPILOT FAILED] Session ended in failure state.`,
            phase: "failed",
        };
    }
    // ====================================================================
    // PIPELINE-AWARE ENFORCEMENT
    // If the state has pipeline tracking, use the pipeline orchestrator
    // for signal detection and stage transitions instead of legacy phases.
    // ====================================================================
    if (hasPipelineTracking(state)) {
        return checkPipelineAutopilot(state, sessionId, workingDir);
    }
    // ====================================================================
    // LEGACY ENFORCEMENT (pre-pipeline states)
    // ====================================================================
    // Check for phase completion signal
    const expectedSignal = getExpectedSignalForPhase(state.phase);
    if (expectedSignal && sessionId && detectSignal(sessionId, expectedSignal)) {
        // Phase complete - transition to next phase
        const nextPhase = getNextPhase(state.phase);
        if (nextPhase) {
            // Handle special transitions
            if (state.phase === "execution" && nextPhase === "qa") {
                const result = transitionRalphToUltraQA(workingDir, sessionId);
                if (!result.success) {
                    // Transition failed, continue in current phase
                    return generateContinuationPrompt(state, workingDir);
                }
            }
            else if (state.phase === "qa" && nextPhase === "validation") {
                const result = transitionUltraQAToValidation(workingDir, sessionId);
                if (!result.success) {
                    return generateContinuationPrompt(state, workingDir, sessionId);
                }
            }
            else if (nextPhase === "complete") {
                transitionToComplete(workingDir, sessionId);
                return {
                    shouldBlock: false,
                    message: `[AUTOPILOT COMPLETE] All phases finished successfully!`,
                    phase: "complete",
                };
            }
            else {
                transitionPhase(workingDir, nextPhase, sessionId);
            }
            // Get new state and generate prompt for next phase
            const newState = readAutopilotState(workingDir, sessionId);
            if (newState) {
                return generateContinuationPrompt(newState, workingDir, sessionId);
            }
        }
    }
    // No signal detected - continue current phase
    return generateContinuationPrompt(state, workingDir, sessionId);
}
/**
 * Generate continuation prompt for current phase
 */
function generateContinuationPrompt(state, directory, sessionId) {
    if (hasNamedWorkflowMarkers(state)) {
        return {
            shouldBlock: false,
            message: "workflow_descriptor_integrity_failed",
            phase: state.phase,
        };
    }
    // Read tool error before generating message
    const toolError = readLastToolError(directory, sessionId);
    const errorGuidance = getToolErrorRetryGuidance(toolError);
    const runtimeInsight = formatAutopilotRuntimeInsight(directory, sessionId);
    // Increment iteration
    state.iteration += 1;
    writeAutopilotState(directory, state, sessionId);
    const planConfig = loadPlanOutputConfig(state.project_path || directory);
    const phasePrompt = getPhasePrompt(state.phase, {
        idea: state.originalIdea || state.prompt || "",
        specPath: state.expansion?.spec_path || `.omc/autopilot/spec.md`,
        planPath: state.planning?.plan_path || resolveAutopilotPlanPath(planConfig),
        openQuestionsPath: resolveOpenQuestionsPlanPath(planConfig),
    });
    const continuationPrompt = `<autopilot-continuation>
${errorGuidance ? errorGuidance + "\n" : ""}
${runtimeInsight ? `${runtimeInsight}\n\n` : ""}
[AUTOPILOT - PHASE: ${state.phase.toUpperCase()} | ITERATION ${state.iteration}/${state.max_iterations}]

Your previous response did not signal phase completion. Continue working on the current phase.

${phasePrompt}

IMPORTANT: When the phase is complete, output the appropriate signal:
- Expansion: EXPANSION_COMPLETE
- Planning: PLANNING_COMPLETE
- Execution: EXECUTION_COMPLETE
- QA: QA_COMPLETE
- Validation: VALIDATION_COMPLETE

</autopilot-continuation>

---

`;
    return {
        shouldBlock: true,
        message: continuationPrompt,
        phase: state.phase,
        metadata: {
            iteration: state.iteration,
            maxIterations: state.max_iterations,
            tasksCompleted: state.execution?.tasks_completed,
            tasksTotal: state.execution?.tasks_total,
            toolError: toolError || undefined,
        },
    };
}
// ============================================================================
// PIPELINE-AWARE ENFORCEMENT
// ============================================================================
/**
 * Pipeline-aware enforcement for autopilot states that have pipeline tracking.
 * Uses the pipeline orchestrator for signal detection and stage transitions.
 */
function checkPipelineAutopilot(state, sessionId, directory) {
    if (hasNamedWorkflowMarkers(state)) {
        return {
            shouldBlock: false,
            message: "workflow_descriptor_integrity_failed",
            phase: state.phase,
        };
    }
    const tracking = readPipelineTracking(state);
    if (!tracking)
        return null;
    // A failed stage is neither complete nor active: report it, never as complete.
    if (tracking.stages[tracking.currentStageIndex]?.status === "failed") {
        return {
            shouldBlock: false,
            message: "[AUTOPILOT FAILED] Pipeline stage failed.",
            phase: "failed",
        };
    }
    const currentAdapter = getCurrentStageAdapter(tracking);
    if (!currentAdapter) {
        // No more stages — pipeline is complete
        return {
            shouldBlock: false,
            message: "[AUTOPILOT COMPLETE] All pipeline stages finished successfully!",
            phase: "complete",
        };
    }
    // Check if the current stage's completion signal has been emitted
    const completionSignal = getCurrentCompletionSignal(tracking);
    if (!hasNamedWorkflowMarkers(state) &&
        completionSignal &&
        sessionId &&
        detectPipelineSignal(sessionId, completionSignal)) {
        // Current stage complete — advance to next stage
        const { adapter: nextAdapter, phase: nextPhase } = advanceStage(directory, sessionId);
        // Check "failed" first: a failed stage returns no adapter, and must not read as complete.
        if (nextPhase === "failed") {
            return {
                shouldBlock: false,
                message: "[AUTOPILOT FAILED] Pipeline stage transition failed.",
                phase: "failed",
            };
        }
        if (!nextAdapter || nextPhase === "complete") {
            // Pipeline complete
            transitionPhase(directory, "complete", sessionId);
            return {
                shouldBlock: false,
                message: "[AUTOPILOT COMPLETE] All pipeline stages finished successfully!",
                phase: "complete",
            };
        }
        // Generate transition + next stage prompt
        const transitionMsg = generateTransitionPrompt(currentAdapter.id, nextAdapter.id);
        // Re-read tracking to get updated state
        const updatedState = readAutopilotState(directory, sessionId);
        const updatedTracking = updatedState
            ? readPipelineTracking(updatedState)
            : null;
        const hudLine = updatedTracking ? formatPipelineHUD(updatedTracking) : "";
        const planConfig = loadPlanOutputConfig(state.project_path || directory);
        const context = {
            idea: state.originalIdea || state.prompt || "",
            directory: state.project_path || directory,
            sessionId,
            specPath: state.expansion?.spec_path || ".omc/autopilot/spec.md",
            planPath: state.planning?.plan_path || resolveAutopilotPlanPath(planConfig),
            openQuestionsPath: resolveOpenQuestionsPlanPath(planConfig),
            config: tracking.pipelineConfig ?? DEFAULT_PIPELINE_CONFIG,
        };
        const stagePrompt = nextAdapter.getPrompt(context);
        return {
            shouldBlock: true,
            message: `<autopilot-pipeline-transition>
${hudLine}

${transitionMsg}

${stagePrompt}
</autopilot-pipeline-transition>

---

`,
            phase: state.phase,
            metadata: {
                iteration: state.iteration,
                maxIterations: state.max_iterations,
            },
        };
    }
    // No signal detected — continue current stage
    incrementStageIteration(directory, sessionId);
    // incrementStageIteration has just written the stage counter. Re-read the
    // file so the overall iteration write below cannot restore the
    // pre-increment pipeline tracking that `state` still holds.
    const current = readAutopilotState(directory, sessionId);
    if (!current)
        return null;
    const toolError = readLastToolError(directory, sessionId);
    const errorGuidance = getToolErrorRetryGuidance(toolError);
    const runtimeInsight = formatAutopilotRuntimeInsight(directory, sessionId);
    // Increment overall iteration
    current.iteration += 1;
    writeAutopilotState(directory, current, sessionId);
    state.iteration = current.iteration;
    const updatedTracking = readPipelineTracking(current);
    const hudLine = updatedTracking ? formatPipelineHUD(updatedTracking) : "";
    const planConfig = loadPlanOutputConfig(state.project_path || directory);
    const context = {
        idea: state.originalIdea || state.prompt || "",
        directory: state.project_path || directory,
        sessionId,
        specPath: state.expansion?.spec_path || ".omc/autopilot/spec.md",
        planPath: state.planning?.plan_path || resolveAutopilotPlanPath(planConfig),
        openQuestionsPath: resolveOpenQuestionsPlanPath(planConfig),
        config: tracking.pipelineConfig ?? DEFAULT_PIPELINE_CONFIG,
    };
    const stagePrompt = currentAdapter.getPrompt(context);
    const continuationPrompt = `<autopilot-pipeline-continuation>
${errorGuidance ? errorGuidance + "\n" : ""}
${runtimeInsight ? `${runtimeInsight}\n\n` : ""}
${hudLine}

[AUTOPILOT PIPELINE - STAGE: ${currentAdapter.name.toUpperCase()} | ITERATION ${state.iteration}/${state.max_iterations}]

Your previous response did not signal stage completion. Continue working on the current stage.

${stagePrompt}

IMPORTANT: When this stage is complete, output the signal: ${currentAdapter.completionSignal}

</autopilot-pipeline-continuation>

---

`;
    return {
        shouldBlock: true,
        message: continuationPrompt,
        phase: state.phase,
        metadata: {
            iteration: state.iteration,
            maxIterations: state.max_iterations,
            tasksCompleted: state.execution?.tasks_completed,
            tasksTotal: state.execution?.tasks_total,
            toolError: toolError || undefined,
        },
    };
}
/**
 * Detect a pipeline-specific signal in the session transcript.
 */
function detectPipelineSignal(sessionId, signal) {
    if (!isSafeSessionId(sessionId))
        return false;
    const claudeDir = getClaudeConfigDir();
    const possiblePaths = [
        join(claudeDir, "sessions", sessionId, "transcript.md"),
        join(claudeDir, "sessions", sessionId, "messages.json"),
        join(claudeDir, "transcripts", `${sessionId}.md`),
    ];
    const escaped = signal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(escaped, "i");
    for (const transcriptPath of possiblePaths) {
        if (existsSync(transcriptPath)) {
            try {
                const content = stripInjectedPromptBlocks(readFileSync(transcriptPath, "utf-8"));
                if (pattern.test(content)) {
                    return true;
                }
            }
            catch {
                continue;
            }
        }
    }
    return false;
}
