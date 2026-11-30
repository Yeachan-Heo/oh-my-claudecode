import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { execSync } from "child_process";
import { createHookOutput, checkPersistentModes, } from "./index.js";
import { clearModeStateFile, writeModeState } from "../../lib/mode-state-io.js";
import { getOmcRoot } from "../../lib/worktree-paths.js";
import { PASTED_ECHO_PROMPT_SENTINEL } from "../autopilot/enforcement.js";
function writeTranscriptWithContext(filePath, contextWindow, inputTokens) {
    writeFileSync(filePath, `${JSON.stringify({
        usage: { context_window: contextWindow, input_tokens: inputTokens },
        context_window: contextWindow,
        input_tokens: inputTokens,
    })}\n`);
}
function activateUltrawork(prompt, sessionId, directory) {
    return writeModeState('ultrawork', {
        active: true,
        original_prompt: prompt,
        session_id: sessionId,
        started_at: new Date().toISOString(),
        last_checked_at: new Date().toISOString(),
        reinforcement_count: 0,
    }, directory, sessionId);
}
function deactivateUltrawork(directory, sessionId) {
    return clearModeStateFile('ultrawork', directory, sessionId);
}
function writeSubagentTrackingState(tempDir, sessionId, agents) {
    // Where the subagent tracker writes (resolveSessionStatePaths, #5148).
    const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "subagent-tracking-state.json"), JSON.stringify({
        agents,
        total_spawned: agents.length,
        total_completed: agents.filter((agent) => agent.status === "completed").length,
        total_failed: agents.filter((agent) => agent.status === "failed").length,
        last_updated: new Date().toISOString(),
    }, null, 2));
}
function writePendingTodo(tempDir, content) {
    mkdirSync(join(tempDir, ".claude"), { recursive: true });
    writeFileSync(join(tempDir, ".claude", "todos.json"), JSON.stringify({
        todos: [
            {
                content,
                status: "pending",
                priority: "high",
            },
        ],
    }));
}
function writeActiveRalphState(tempDir, sessionId) {
    const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
        active: true,
        iteration: 1,
        max_iterations: 50,
        session_id: sessionId,
        started_at: new Date().toISOString(),
        last_checked_at: new Date().toISOString(),
        prompt: "Test ralph task",
    }));
}
function writeRunningBackgroundTask(tempDir, sessionId) {
    const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "hud-state.json"), JSON.stringify({
        timestamp: new Date().toISOString(),
        sessionId,
        backgroundTasks: [
            {
                id: "bash-bg-1",
                description: "npm run long-backtest",
                agentType: "bash",
                startedAt: new Date().toISOString(),
                status: "running",
            },
        ],
    }));
}
function writePendingScheduledWakeup(tempDir, sessionId) {
    const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "scheduled-wakeup-state.json"), JSON.stringify({
        active: true,
        pending: true,
        status: "pending",
        session_id: sessionId,
        created_at: new Date().toISOString(),
        due_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    }));
}
function writeLegacyModeState(tempDir, fileName, state) {
    const stateDir = join(tempDir, ".omc", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, fileName), JSON.stringify(state, null, 2));
}
function writeWorkflowTombstone(tempDir, sessionId, mode) {
    const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, "skill-active-state.json"), JSON.stringify({
        version: 2,
        active_skills: {
            [mode]: {
                skill_name: mode,
                started_at: new Date(Date.now() - 60_000).toISOString(),
                completed_at: new Date().toISOString(),
                session_id: sessionId,
                mode_state_path: `${mode}-state.json`,
                initialized_mode: mode,
                initialized_state_path: join(tempDir, ".omc", "state", `${mode}-state.json`),
                initialized_session_state_path: join(sessionDir, `${mode}-state.json`),
            },
        },
    }, null, 2));
}
function resolveCentralizedStateDir(directory, customStateDir) {
    const previous = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = customStateDir;
    try {
        return join(getOmcRoot(directory), "state");
    }
    finally {
        if (previous === undefined) {
            delete process.env.OMC_STATE_DIR;
        }
        else {
            process.env.OMC_STATE_DIR = previous;
        }
    }
}
describe("Stop Hook Blocking Contract", () => {
    describe("createHookOutput", () => {
        it("returns continue: false when shouldBlock is true", () => {
            const result = {
                shouldBlock: true,
                message: "Continue working",
                mode: "ralph",
            };
            const output = createHookOutput(result);
            expect(output.continue).toBe(false);
            expect(output.message).toBe("Continue working");
        });
        it("returns continue: true when shouldBlock is false", () => {
            const result = {
                shouldBlock: false,
                message: "",
                mode: "none",
            };
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
        });
        it("returns continue: true when shouldBlock is false with message", () => {
            const result = {
                shouldBlock: false,
                message: "[RALPH LOOP COMPLETE] Done!",
                mode: "none",
            };
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
            expect(output.message).toBe("[RALPH LOOP COMPLETE] Done!");
        });
        it("returns continue: false for generic skill-state blocking", () => {
            const result = {
                shouldBlock: true,
                message: "[SKILL ACTIVE] Skill is still running.",
                mode: "skill-active",
                metadata: { reinforcementCount: 3 },
            };
            const output = createHookOutput(result);
            expect(output.continue).toBe(false);
            expect(output.message).toContain("SKILL ACTIVE");
        });
        it("returns continue: false for autopilot mode blocking", () => {
            const result = {
                shouldBlock: true,
                message: "[AUTOPILOT] Continue working",
                mode: "autopilot",
                metadata: { phase: "execution" },
            };
            const output = createHookOutput(result);
            expect(output.continue).toBe(false);
        });
        it("returns continue: false for autoresearch mode blocking", () => {
            const result = {
                shouldBlock: true,
                message: "[AUTORESEARCH] Continue iterating",
                mode: "autoresearch",
                metadata: { phase: "running" },
            };
            const output = createHookOutput(result);
            expect(output.continue).toBe(false);
            expect(output.message).toContain("AUTORESEARCH");
        });
        it("returns undefined message when result message is empty", () => {
            const result = {
                shouldBlock: false,
                message: "",
                mode: "none",
            };
            const output = createHookOutput(result);
            expect(output.message).toBeUndefined();
        });
    });
    describe("checkPersistentModes -> createHookOutput integration", () => {
        let tempDir;
        beforeEach(() => {
            tempDir = mkdtempSync(join(tmpdir(), "stop-hook-blocking-test-"));
            execSync("git init", { cwd: tempDir });
        });
        afterEach(() => {
            rmSync(tempDir, { recursive: true, force: true });
        });
        it("ignores ultrawork states that are still awaiting skill confirmation", async () => {
            const sessionId = "ultrawork-awaiting-confirmation";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                awaiting_confirmation: true,
                started_at: new Date().toISOString(),
                original_prompt: "Test task",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
            }));
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("none");
        });
        it("blocks stop while autoresearch max-runtime remains", async () => {
            const sessionId = "autoresearch-active";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autoresearch-state.json"), JSON.stringify({
                active: true,
                session_id: sessionId,
                mission_slug: "demo",
                current_phase: "running",
                started_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                deadline_at: new Date(Date.now() + 60_000).toISOString(),
                iteration: 2,
            }));
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(true);
            expect(result.mode).toBe("autoresearch");
            expect(result.message).toContain("AUTORESEARCH - STATEFUL MISSION ACTIVE");
            expect(result.message).toContain("demo");
        });
        it("releases autoresearch when max-runtime ceiling is reached", async () => {
            const sessionId = "autoresearch-expired";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            const statePath = join(sessionDir, "autoresearch-state.json");
            writeFileSync(statePath, JSON.stringify({
                active: true,
                session_id: sessionId,
                mission_slug: "demo",
                current_phase: "running",
                started_at: new Date(Date.now() - 120_000).toISOString(),
                updated_at: new Date().toISOString(),
                deadline_at: new Date(Date.now() - 1_000).toISOString(),
                iteration: 3,
            }));
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("autoresearch");
            expect(result.message).toContain("Max-runtime ceiling reached");
            const updated = JSON.parse(readFileSync(statePath, 'utf-8'));
            expect(updated.active).toBe(false);
            expect(updated.current_phase).toBe('stopped');
            expect(updated.stop_reason).toBe('max-runtime ceiling reached');
        });
        it("blocks stop when autoresearch only exists on the legacy shared path", async () => {
            const sessionId = "autoresearch-legacy-active";
            writeLegacyModeState(tempDir, "autoresearch-state.json", {
                active: true,
                mission_slug: "legacy-demo",
                current_phase: "running",
                started_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                deadline_at: new Date(Date.now() + 60_000).toISOString(),
                iteration: 4,
            });
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(true);
            expect(result.mode).toBe("autoresearch");
            expect(result.message).toContain("AUTORESEARCH - STATEFUL MISSION ACTIVE");
            expect(result.message).toContain("legacy-demo");
        });
        it("does not leak foreign-session legacy autoresearch state", async () => {
            const sessionId = "autoresearch-session-a";
            writeLegacyModeState(tempDir, "autoresearch-state.json", {
                active: true,
                session_id: "autoresearch-session-b",
                mission_slug: "foreign-demo",
                current_phase: "running",
                started_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
                deadline_at: new Date(Date.now() + 60_000).toISOString(),
                iteration: 1,
            });
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("none");
        });
        it("releases expired autoresearch discovered through the legacy shared bridge", async () => {
            const sessionId = "autoresearch-legacy-expired";
            const statePath = join(tempDir, ".omc", "state", "autoresearch-state.json");
            writeLegacyModeState(tempDir, "autoresearch-state.json", {
                active: true,
                mission_slug: "legacy-expired",
                current_phase: "running",
                started_at: new Date(Date.now() - 120_000).toISOString(),
                updated_at: new Date().toISOString(),
                deadline_at: new Date(Date.now() - 1_000).toISOString(),
                iteration: 5,
            });
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("autoresearch");
            expect(result.message).toContain("Max-runtime ceiling reached");
            const updated = JSON.parse(readFileSync(statePath, 'utf-8'));
            expect(updated.active).toBe(false);
            expect(updated.current_phase).toBe('stopped');
            expect(updated.stop_reason).toBe('max-runtime ceiling reached');
        });
        it("stale awaiting_confirmation does not suppress ultrawork enforcement", async () => {
            const sessionId = "ultrawork-stale-awaiting-confirmation";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            mkdirSync(join(tempDir, '.claude'), { recursive: true });
            writeFileSync(join(tempDir, '.claude', 'todos.json'), JSON.stringify({
                todos: [
                    {
                        content: 'resume the queued task',
                        status: 'pending',
                        priority: 'high'
                    }
                ]
            }));
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                awaiting_confirmation: true,
                awaiting_confirmation_set_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
                started_at: new Date().toISOString(),
                original_prompt: "Test task",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
            }));
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("none");
        });
        it("does not use fresh last_checked_at as fallback for stale awaiting_confirmation", async () => {
            const sessionId = "ultrawork-fresh-last-checked-still-stale-confirmation";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            mkdirSync(join(tempDir, '.claude'), { recursive: true });
            writeFileSync(join(tempDir, '.claude', 'todos.json'), JSON.stringify({
                todos: [
                    {
                        content: 'resume the queued task',
                        status: 'pending',
                        priority: 'high'
                    }
                ]
            }));
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                awaiting_confirmation: true,
                started_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
                original_prompt: "Test task",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
            }));
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("none");
        });
        it("ignores retired ultrawork while incomplete work remains", async () => {
            const sessionId = "test-session-block";
            activateUltrawork("Fix the bug", sessionId, tempDir);
            mkdirSync(join(tempDir, '.claude'), { recursive: true });
            writeFileSync(join(tempDir, '.claude', 'todos.json'), JSON.stringify({
                todos: [
                    {
                        content: 'finish the bug fix',
                        status: 'pending',
                        priority: 'high'
                    }
                ]
            }));
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
            expect(output.message).toBeUndefined();
        });
        it("does not mutate retired state when tracked work is complete", async () => {
            const sessionId = "test-session-complete";
            activateUltrawork("Task complete", sessionId, tempDir);
            const statePath = join(tempDir, '.omc', 'state', 'sessions', sessionId, 'ultrawork-state.json');
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe('none');
            expect(result.message).toBe('');
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
            expect(output.message).toBeUndefined();
            expect(() => readFileSync(statePath, 'utf-8')).not.toThrow();
        });
        it("allows stop for deactivated ultrawork (shouldBlock: false -> continue: true)", async () => {
            const sessionId = "test-session-allow";
            activateUltrawork("Task complete", sessionId, tempDir);
            deactivateUltrawork(tempDir, sessionId);
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
        });
        it("allows stop when no active modes (shouldBlock: false -> continue: true)", async () => {
            const result = await checkPersistentModes("any-session", tempDir);
            expect(result.shouldBlock).toBe(false);
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
        });
        it("does not fire ralph stop reinforcement when authoritative registry is empty after cancel tombstone", async () => {
            const sessionId = "ralph-stale-restored-after-cancel";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 7,
                max_iterations: 100,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                prompt: "stale restored task",
            }, null, 2));
            writeWorkflowTombstone(tempDir, sessionId, "ralph");
            const { getActiveModes } = await import("../mode-registry/index.js");
            expect(getActiveModes(tempDir, sessionId)).not.toContain("ralph");
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("none");
            expect(result.message).not.toContain("[RALPH LOOP");
        });
        it("does not fire ultrawork stop reinforcement when authoritative registry is empty after cancel tombstone", async () => {
            const sessionId = "ultrawork-stale-restored-after-cancel";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writePendingTodo(tempDir, "pending work should not revive stale ultrawork");
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                started_at: new Date().toISOString(),
                original_prompt: "stale restored ultrawork",
                session_id: sessionId,
                reinforcement_count: 3,
                last_checked_at: new Date().toISOString(),
            }, null, 2));
            writeWorkflowTombstone(tempDir, sessionId, "ultrawork");
            const { getActiveModes } = await import("../mode-registry/index.js");
            expect(getActiveModes(tempDir, sessionId)).not.toContain("ultrawork");
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.mode).not.toBe("ultrawork");
            expect(result.message).not.toContain("[ULTRAWORK");
        });
        it("still fires ralph stop reinforcement when authoritative registry reports active ralph", async () => {
            const sessionId = "ralph-active-registry";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 100,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                prompt: "active task",
            }, null, 2));
            const { getActiveModes } = await import("../mode-registry/index.js");
            expect(getActiveModes(tempDir, sessionId)).toContain("ralph");
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(true);
            expect(result.mode).toBe("ralph");
            expect(result.message).toContain("[RALPH - ITERATION");
        });
        it("allows stop after broad clear removes leftover session-scoped state", async () => {
            const sessionA = "test-broad-clear-a";
            const sessionB = "test-broad-clear-b";
            const stateDir = join(tempDir, '.omc', 'state');
            const sessionADir = join(stateDir, 'sessions', sessionA);
            const sessionBDir = join(stateDir, 'sessions', sessionB);
            mkdirSync(sessionADir, { recursive: true });
            mkdirSync(sessionBDir, { recursive: true });
            writeFileSync(join(sessionADir, 'ralph-state.json'), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 10,
                session_id: sessionA,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            writeFileSync(join(sessionBDir, 'ralph-state.json'), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 10,
                session_id: sessionB,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const { clearModeStateFile } = await import('../../lib/mode-state-io.js');
            expect(clearModeStateFile('ralph', tempDir)).toBe(true);
            const resultA = await checkPersistentModes(sessionA, tempDir);
            const outputA = createHookOutput(resultA);
            expect(outputA.continue).toBe(true);
            expect(resultA.shouldBlock).toBe(false);
            const resultB = await checkPersistentModes(sessionB, tempDir);
            const outputB = createHookOutput(resultB);
            expect(outputB.continue).toBe(true);
            expect(resultB.shouldBlock).toBe(false);
        });
        it("allows stop for context limit even with active mode", async () => {
            const sessionId = "test-context-limit";
            activateUltrawork("Important task", sessionId, tempDir);
            const stopContext = {
                stop_reason: "context_limit",
            };
            const result = await checkPersistentModes(sessionId, tempDir, stopContext);
            expect(result.shouldBlock).toBe(false);
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
        });
        it("allows stop for user abort even with active mode", async () => {
            const sessionId = "test-user-abort";
            activateUltrawork("Important task", sessionId, tempDir);
            const stopContext = {
                user_requested: true,
            };
            const result = await checkPersistentModes(sessionId, tempDir, stopContext);
            expect(result.shouldBlock).toBe(false);
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
        });
        it("allows stop for rate limit even with active mode", async () => {
            const sessionId = "test-rate-limit";
            activateUltrawork("Important task", sessionId, tempDir);
            const stopContext = {
                stop_reason: "rate_limit",
            };
            const result = await checkPersistentModes(sessionId, tempDir, stopContext);
            expect(result.shouldBlock).toBe(false);
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
        });
        it("allows stop for critical transcript context even with active autopilot", async () => {
            const sessionId = "test-autopilot-critical-context";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const transcriptPath = join(tempDir, "transcript.jsonl");
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                phase: "execution",
                session_id: sessionId,
                iteration: 2,
                max_iterations: 20,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
            }));
            writeTranscriptWithContext(transcriptPath, 1000, 960);
            const result = await checkPersistentModes(sessionId, tempDir, {
                transcript_path: transcriptPath,
                stop_reason: "end_turn",
            });
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("none");
            const output = createHookOutput(result);
            expect(output.continue).toBe(true);
            expect(output.message).toBeUndefined();
        });
        it("blocks stop for active ralph loop", async () => {
            const sessionId = "test-ralph-block";
            writeActiveRalphState(tempDir, sessionId);
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(true);
            expect(result.mode).toBe("ralph");
            const output = createHookOutput(result);
            expect(output.continue).toBe(false);
            expect(output.message).toContain("RALPH");
        });
        it("does not block stop for expired autopilot state armed from a sanitized pasted-echo prompt (#4250)", async () => {
            const sessionId = "test-autopilot-pasted-echo-sentinel";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            const armedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                original_prompt: PASTED_ECHO_PROMPT_SENTINEL,
                session_id: sessionId,
                started_at: armedAt,
                last_checked_at: armedAt,
                reinforcement_count: 14,
                awaiting_confirmation: true,
                awaiting_confirmation_set_at: armedAt,
            }));
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
        });
        it("does not reinforce active ralph while an owned background Bash task is pending", async () => {
            const sessionId = "test-ralph-bg-bash-pending";
            writeActiveRalphState(tempDir, sessionId);
            writeRunningBackgroundTask(tempDir, sessionId);
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("none");
        });
        it("does not reinforce active ralph while a scheduled wakeup is pending", async () => {
            const sessionId = "test-ralph-wakeup-pending";
            writeActiveRalphState(tempDir, sessionId);
            writePendingScheduledWakeup(tempDir, sessionId);
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("none");
        });
        it("keeps blocking active ralph loop when stop reason is interrupt", async () => {
            const sessionId = "test-ralph-interrupt";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 50,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                prompt: "Test ralph task",
            }));
            const result = await checkPersistentModes(sessionId, tempDir, {
                stop_reason: "interrupt",
            });
            expect(result.shouldBlock).toBe(true);
            expect(result.mode).toBe("ralph");
            const output = createHookOutput(result);
            expect(output.continue).toBe(false);
            expect(output.message).toContain("RALPH");
        });
        it("ignores stale legacy ralph state when no session is provided", async () => {
            const staleAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
            writeLegacyModeState(tempDir, "ralph-state.json", {
                active: true,
                iteration: 1,
                max_iterations: 50,
                started_at: staleAt,
                last_checked_at: staleAt,
                prompt: "Stale legacy ralph task",
            });
            const result = await checkPersistentModes(undefined, tempDir);
            expect(result.shouldBlock).toBe(false);
            expect(result.mode).toBe("none");
        });
        it("blocks stop for active skill state", async () => {
            const sessionId = "test-skill-block";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "skill-active-state.json"), JSON.stringify({
                active: true,
                skill_name: "ralplan",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                reinforcement_count: 0,
                max_reinforcements: 5,
                stale_ttl_ms: 15 * 60 * 1000,
            }));
            const result = await checkPersistentModes(sessionId, tempDir);
            expect(result.shouldBlock).toBe(true);
            expect(result.mode).toBe("skill-active");
            const output = createHookOutput(result);
            expect(output.continue).toBe(false);
            expect(output.message).toContain("ralplan");
        });
    });
    describe("persistent-mode.mjs script blocking contract", () => {
        let tempDir;
        const scriptPath = join(process.cwd(), "scripts", "persistent-mode.mjs");
        function runScript(input) {
            try {
                const result = execSync(`node "${scriptPath}"`, {
                    encoding: "utf-8",
                    timeout: 5000,
                    input: JSON.stringify(input),
                    env: { ...process.env, NODE_ENV: "test" },
                });
                const lines = result.trim().split("\n");
                return JSON.parse(lines[lines.length - 1]);
            }
            catch (error) {
                const execError = error;
                if (execError.stdout) {
                    const lines = execError.stdout.trim().split("\n");
                    return JSON.parse(lines[lines.length - 1]);
                }
                throw error;
            }
        }
        beforeEach(() => {
            tempDir = mkdtempSync(join(tmpdir(), "stop-hook-mjs-test-"));
            execSync("git init", { cwd: tempDir });
        });
        afterEach(() => {
            rmSync(tempDir, { recursive: true, force: true });
        });
        const stopHookActiveModes = [
            "ralph",
            "autopilot",
            "ultragoal",
            "pipeline",
            "team",
            "swarm",
        ];
        function makeCaseDir(caseName) {
            const caseDir = join(tempDir, caseName);
            mkdirSync(caseDir, { recursive: true });
            execSync("git init -q", { cwd: caseDir });
            return caseDir;
        }
        function writeActiveStopHookModeState(caseDir, sessionId, mode) {
            const stateDir = join(caseDir, ".omc", "state");
            const sessionDir = join(stateDir, "sessions", sessionId);
            const now = new Date().toISOString();
            if (mode === "swarm") {
                mkdirSync(stateDir, { recursive: true });
                writeFileSync(join(stateDir, "swarm-active.marker"), "");
                writeFileSync(join(stateDir, "swarm-summary.json"), JSON.stringify({
                    active: true,
                    tasks_pending: 1,
                    tasks_claimed: 0,
                    reinforcement_count: 0,
                    started_at: now,
                    last_checked_at: now,
                    project_path: caseDir,
                }));
                return;
            }
            mkdirSync(sessionDir, { recursive: true });
            const baseState = {
                active: true,
                session_id: sessionId,
                started_at: now,
                last_checked_at: now,
                project_path: caseDir,
                reinforcement_count: 0,
            };
            const stateByMode = {
                ralph: {
                    ...baseState,
                    iteration: 1,
                    max_iterations: 50,
                    prompt: "Test ralph task",
                },
                autopilot: {
                    ...baseState,
                    current_phase: "execution",
                },
                ultragoal: {
                    ...baseState,
                    current_phase: "in_progress",
                    max_reinforcements: 50,
                    objective: "Test ultragoal objective",
                },
                pipeline: {
                    ...baseState,
                    current_stage: 0,
                    stages: [{ name: "stage-one" }],
                },
                team: {
                    ...baseState,
                    current_phase: "team-exec",
                },
            };
            writeFileSync(join(sessionDir, `${mode}-state.json`), JSON.stringify(stateByMode[mode], null, 2));
        }
        it.each(stopHookActiveModes)("returns continue without decision:block when stop_hook_active is true and %s state is active", (mode) => {
            const caseDir = makeCaseDir(`stop-hook-active-${mode}`);
            const sessionId = `stop-hook-active-${mode}`;
            writeActiveStopHookModeState(caseDir, sessionId, mode);
            const output = runScript({
                directory: caseDir,
                sessionId,
                stop_hook_active: true,
            });
            expect(output.continue).toBe(true);
            expect(output.suppressOutput).toBe(true);
            expect(output.decision).not.toBe("block");
        });
        it.each(stopHookActiveModes)("preserves normal decision:block behavior when stop_hook_active is false and %s state is active", (mode) => {
            const caseDir = makeCaseDir(`stop-hook-inactive-false-${mode}`);
            const sessionId = `stop-hook-inactive-false-${mode}`;
            writeActiveStopHookModeState(caseDir, sessionId, mode);
            const output = runScript({
                directory: caseDir,
                sessionId,
                stop_hook_active: false,
            });
            expect(output.decision).toBe("block");
        });
        it.each(stopHookActiveModes)("preserves normal decision:block behavior when stop_hook_active is absent and %s state is active", (mode) => {
            const caseDir = makeCaseDir(`stop-hook-inactive-absent-${mode}`);
            const sessionId = `stop-hook-inactive-absent-${mode}`;
            writeActiveStopHookModeState(caseDir, sessionId, mode);
            const output = runScript({ directory: caseDir, sessionId });
            expect(output.decision).toBe("block");
        });
        it("does not block on retired ultraqa state (issue #3826)", () => {
            const caseDir = makeCaseDir("retired-ultraqa-not-blocking");
            const sessionId = "retired-ultraqa-not-blocking";
            const sessionDir = join(caseDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ultraqa-state.json"), JSON.stringify({
                active: true,
                cycle: 1,
                max_cycles: 10,
                all_passing: false,
                session_id: sessionId,
                started_at: new Date().toISOString(),
            }));
            const output = runScript({ directory: caseDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).not.toBe("block");
        });
        it("returns continue: true when ralph is awaiting confirmation", () => {
            const sessionId = "ralph-awaiting-confirmation-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                awaiting_confirmation: true,
                iteration: 1,
                max_iterations: 50,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                prompt: "Test task",
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("returns decision: block when ralph is active", () => {
            const sessionId = "ralph-mjs-test";
            writeActiveRalphState(tempDir, sessionId);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.decision).toBe("block");
        });
        it("returns continue: true for active ralph with pending background Bash task", () => {
            const sessionId = "ralph-mjs-bg-bash-pending";
            writeActiveRalphState(tempDir, sessionId);
            writeRunningBackgroundTask(tempDir, sessionId);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(String(output.reason || "")).not.toContain("[RALPH LOOP");
        });
        it("returns continue: true for active ralph with pending scheduled wakeup", () => {
            const sessionId = "ralph-mjs-wakeup-pending";
            writeActiveRalphState(tempDir, sessionId);
            writePendingScheduledWakeup(tempDir, sessionId);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(String(output.reason || "")).not.toContain("[RALPH LOOP");
        });
        it("returns continue: true for active ralph with a running delegated subagent", () => {
            const sessionId = "ralph-mjs-subagent-running";
            writeActiveRalphState(tempDir, sessionId);
            writeSubagentTrackingState(tempDir, sessionId, [
                {
                    agent_id: "agent-mjs-running",
                    agent_type: "executor",
                    started_at: new Date().toISOString(),
                    parent_mode: "ralph",
                    status: "running",
                },
            ]);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(String(output.reason || "")).not.toContain("[RALPH LOOP");
        });
        it("returns decision: block for active ralph when the only delegated subagent has completed", () => {
            // Negative control: a completed (non-running) subagent must NOT suppress
            // the boulder — only an in-flight one does. Proves the gate has teeth.
            const sessionId = "ralph-mjs-subagent-done";
            writeActiveRalphState(tempDir, sessionId);
            writeSubagentTrackingState(tempDir, sessionId, [
                {
                    agent_id: "agent-mjs-done",
                    agent_type: "executor",
                    started_at: new Date(Date.now() - 60_000).toISOString(),
                    completed_at: new Date().toISOString(),
                    parent_mode: "ralph",
                    status: "completed",
                },
            ]);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.decision).toBe("block");
        });
        it("returns continue: true for tombstoned stale ralph state", () => {
            const sessionId = "ralph-mjs-tombstoned";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 9,
                max_iterations: 100,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                prompt: "stale restored ralph",
            }));
            writeWorkflowTombstone(tempDir, sessionId, "ralph");
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(String(output.reason || "")).not.toContain("[RALPH LOOP");
        });
        it("ignores retired ultrawork state", () => {
            const sessionId = "ultrawork-mjs-test";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                started_at: new Date().toISOString(),
                original_prompt: "Test task",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("does not emit retired ultrawork reinforcement", () => {
            const sessionId = "ultrawork-mjs-no-original-task-echo";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const longOriginalPrompt = "Original prompt should not be echoed. ".repeat(20);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                started_at: new Date().toISOString(),
                original_prompt: longOriginalPrompt,
                current_objective: "Fix issue #2971 Stop-hook reinforcement",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({ directory: tempDir, sessionId });
            const reason = String(output.reason || "");
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(reason).toBe("");
        });
        it("does not surface retired ultrawork cancel guidance", () => {
            const sessionId = "ultrawork-mjs-first-cancel-guidance";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                started_at: new Date().toISOString(),
                original_prompt: "Do some ultrawork",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({ directory: tempDir, sessionId });
            const reason = String(output.reason || "");
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(reason).toBe("");
        });
        it("returns continue: true for tombstoned stale ultrawork state", () => {
            const sessionId = "ultrawork-mjs-tombstoned";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                started_at: new Date().toISOString(),
                original_prompt: "stale restored ultrawork",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
            }));
            writeWorkflowTombstone(tempDir, sessionId, "ultrawork");
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(String(output.reason || "")).not.toContain("[ULTRAWORK");
        });
        it("returns continue: true for stale legacy ultrawork state without a session", () => {
            const staleAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
            writeLegacyModeState(tempDir, "ultrawork-state.json", {
                active: true,
                started_at: staleAt,
                original_prompt: "Stale legacy ultrawork task",
                reinforcement_count: 0,
                last_checked_at: staleAt,
            });
            const output = runScript({ directory: tempDir });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("returns continue: true for context limit stop", () => {
            const sessionId = "ctx-limit-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 50,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
                stop_reason: "context_limit",
            });
            expect(output.continue).toBe(true);
        });
        it("returns continue: true for critical transcript context when autopilot is active", () => {
            const sessionId = "autopilot-critical-context-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const transcriptPath = join(tempDir, "transcript.jsonl");
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                phase: "execution",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
            }));
            writeTranscriptWithContext(transcriptPath, 1000, 960);
            const output = runScript({
                directory: tempDir,
                sessionId,
                transcript_path: transcriptPath,
                stop_reason: "end_turn",
            });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("uses current_phase when autopilot phase is missing in mjs script", () => {
            const sessionId = "autopilot-current-phase-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                current_phase: "execution",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.decision).toBe("block");
            expect(String(output.reason || "")).toContain("[AUTOPILOT - Phase: execution]");
            expect(String(output.reason || "")).not.toContain("unspecified");
        });
        it("allows terminal current_phase-only autopilot state in mjs script", () => {
            const sessionId = "autopilot-current-phase-complete-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                current_phase: "complete",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("cleans orphaned unspecified autopilot routing echo state instead of reinforcing in mjs script", () => {
            const sessionId = "autopilot-routing-echo-orphan-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const autopilotPath = join(sessionDir, "autopilot-state.json");
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(autopilotPath, JSON.stringify({
                active: true,
                originalIdea: "[MAGIC KEYWORD: AUTOPILOT]",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                reinforcement_count: 0,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(existsSync(autopilotPath)).toBe(false);
        });
        it("cleans slash autopilot execute routing echo state instead of reinforcing in mjs script", () => {
            const sessionId = "autopilot-slash-routing-echo-orphan-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const autopilotPath = join(sessionDir, "autopilot-state.json");
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(autopilotPath, JSON.stringify({
                active: true,
                original_prompt: "/oh-my-claudecode:autopilot execute",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                reinforcement_count: 0,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(existsSync(autopilotPath)).toBe(false);
        });
        it("cleans expired autopilot state armed from a sanitized pasted-echo prompt in mjs script (#4250)", () => {
            const sessionId = "autopilot-pasted-echo-sentinel-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const autopilotPath = join(sessionDir, "autopilot-state.json");
            mkdirSync(sessionDir, { recursive: true });
            const armedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
            writeFileSync(autopilotPath, JSON.stringify({
                active: true,
                original_prompt: "(prompt omitted: pasted system echo)",
                session_id: sessionId,
                started_at: armedAt,
                last_checked_at: armedAt,
                reinforcement_count: 14,
                awaiting_confirmation: true,
                awaiting_confirmation_set_at: armedAt,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(existsSync(autopilotPath)).toBe(false);
        });
        it("does not clear slash autopilot state once a real phase is present in mjs script", () => {
            const sessionId = "autopilot-slash-active-phase-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const autopilotPath = join(sessionDir, "autopilot-state.json");
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(autopilotPath, JSON.stringify({
                active: true,
                phase: "expansion",
                original_prompt: "/oh-my-claudecode:autopilot execute",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                reinforcement_count: 0,
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.decision).toBe("block");
            expect(existsSync(autopilotPath)).toBe(true);
        });
        it("returns decision: block when autopilot awaiting_confirmation is stale", () => {
            const sessionId = "autopilot-stale-awaiting-confirmation-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                phase: "execution",
                iteration: 1,
                max_iterations: 10,
                awaiting_confirmation: true,
                awaiting_confirmation_set_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
                originalIdea: "test",
                expansion: { analyst_complete: false, architect_complete: false, spec_path: null, requirements_summary: "", tech_stack: [] },
                planning: { plan_path: null, architect_iterations: 0, approved: false },
                execution: { ralph_iterations: 0, tasks_completed: 0, tasks_total: 0, files_created: [], files_modified: [] },
                qa: { build_status: "pending", lint_status: "pending", test_status: "pending" },
                validation: { architects_spawned: 0, verdicts: [], all_approved: false, validation_rounds: 0 },
                started_at: new Date().toISOString(),
                completed_at: null,
                phase_durations: {},
                total_agents_spawned: 0,
                wisdom_entries: 0,
                session_id: sessionId,
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.decision).toBe("block");
        });
        it("returns continue: true for user abort", () => {
            const sessionId = "abort-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 50,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
                user_requested: true,
            });
            expect(output.continue).toBe(true);
        });
        it("does not block explicit /ralplan startup while awaiting confirmation", () => {
            const sessionId = "ralplan-explicit-slash-startup";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralplan-state.json"), JSON.stringify({
                active: true,
                session_id: sessionId,
                current_phase: "ralplan",
                original_prompt: "/oh-my-claudecode:ralplan issue #2622",
                awaiting_confirmation: true,
                awaiting_confirmation_set_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("returns continue: true when ultrawork is awaiting confirmation in cjs script", () => {
            const sessionId = "ultrawork-awaiting-confirmation-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                awaiting_confirmation: true,
                started_at: new Date().toISOString(),
                original_prompt: "Test task",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("returns decision: block when autopilot awaiting_confirmation is stale in cjs script", () => {
            const sessionId = "autopilot-stale-awaiting-confirmation-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                phase: "execution",
                iteration: 1,
                max_iterations: 10,
                awaiting_confirmation: true,
                awaiting_confirmation_set_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
                originalIdea: "test",
                expansion: { analyst_complete: false, architect_complete: false, spec_path: null, requirements_summary: "", tech_stack: [] },
                planning: { plan_path: null, architect_iterations: 0, approved: false },
                execution: { ralph_iterations: 0, tasks_completed: 0, tasks_total: 0, files_created: [], files_modified: [] },
                qa: { build_status: "pending", lint_status: "pending", test_status: "pending" },
                validation: { architects_spawned: 0, verdicts: [], all_approved: false, validation_rounds: 0 },
                started_at: new Date().toISOString(),
                completed_at: null,
                phase_durations: {},
                total_agents_spawned: 0,
                wisdom_entries: 0,
                session_id: sessionId,
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.decision).toBe("block");
        });
        it("returns continue: true for authentication error stop", () => {
            const sessionId = "auth-error-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 50,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
                stop_reason: "oauth_expired",
            });
            expect(output.continue).toBe(true);
        });
        it("returns continue: true for ScheduleWakeup-triggered stop", () => {
            const sessionId = "scheduled-wakeup-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 50,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
                stop_reason: "ScheduleWakeup",
            });
            expect(output.continue).toBe(true);
        });
        it("returns continue: true when no modes are active", () => {
            const output = runScript({ directory: tempDir, sessionId: "no-modes" });
            expect(output.continue).toBe(true);
        });
        it("fails open for missing/unknown Team phase in script", () => {
            const sessionId = "team-phase-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "team-state.json"), JSON.stringify({
                active: true,
                session_id: sessionId,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
            }));
            const missingPhaseOutput = runScript({ directory: tempDir, sessionId });
            expect(missingPhaseOutput.continue).toBe(true);
            writeFileSync(join(sessionDir, "team-state.json"), JSON.stringify({
                active: true,
                session_id: sessionId,
                current_phase: "phase-does-not-exist",
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
            }));
            const unknownPhaseOutput = runScript({ directory: tempDir, sessionId });
            expect(unknownPhaseOutput.continue).toBe(true);
        });
        it("applies Team circuit breaker after max reinforcements in script", () => {
            const sessionId = "team-breaker-mjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "team-state.json"), JSON.stringify({
                active: true,
                session_id: sessionId,
                current_phase: "team-exec",
                reinforcement_count: 20,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
        });
        it("returns continue: true for terminal autopilot state", () => {
            const sessionId = "autopilot-complete";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                phase: "complete",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
        });
    });
    describe("persistent-mode.cjs script blocking contract", () => {
        let tempDir;
        const scriptPath = join(process.cwd(), "scripts", "persistent-mode.cjs");
        function runScript(input, envOverrides = {}) {
            try {
                const result = execSync(`node "${scriptPath}"`, {
                    encoding: "utf-8",
                    timeout: 5000,
                    input: JSON.stringify(input),
                    env: { ...process.env, NODE_ENV: "test", ...envOverrides },
                });
                const lines = result.trim().split("\n");
                return JSON.parse(lines[lines.length - 1]);
            }
            catch (error) {
                const execError = error;
                if (execError.stdout) {
                    const lines = execError.stdout.trim().split("\n");
                    return JSON.parse(lines[lines.length - 1]);
                }
                throw error;
            }
        }
        beforeEach(() => {
            tempDir = mkdtempSync(join(tmpdir(), "stop-hook-cjs-test-"));
            execSync("git init", { cwd: tempDir });
            delete process.env.OMC_STATE_DIR;
        });
        afterEach(() => {
            delete process.env.OMC_STATE_DIR;
            rmSync(tempDir, { recursive: true, force: true });
        });
        it("reads centralized session state when OMC_STATE_DIR is set", () => {
            const sessionId = "centralized-state-cjs";
            const customStateDir = join(tempDir, "centralized-state");
            const centralizedStateDir = resolveCentralizedStateDir(tempDir, customStateDir);
            const sessionDir = join(centralizedStateDir, "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 100,
                prompt: "Centralized task",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({ directory: tempDir, sessionId }, { OMC_STATE_DIR: customStateDir });
            expect(output.decision).toBe("block");
            expect(output.reason).toContain("RALPH");
        });
        it("does not block or echo the retired ultrawork prompt in cjs script", () => {
            const sessionId = "ultrawork-cjs-no-original-task-echo";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const longOriginalPrompt = "Cached original prompt should stay out of stop output. ".repeat(20);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                started_at: new Date().toISOString(),
                original_prompt: longOriginalPrompt,
                task_summary: "Finish the Stop-hook prompt echo fix",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            const reason = String(output.reason || "");
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(reason).toBe("");
        });
        it("does not surface retired ultrawork cancel guidance in cjs script", () => {
            const sessionId = "ultrawork-cjs-first-cancel-guidance";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                started_at: new Date().toISOString(),
                original_prompt: "Do some cjs ultrawork",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            const reason = String(output.reason || "");
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(reason).not.toContain("[ULTRAWORK");
            expect(reason).not.toContain("/oh-my-claudecode:cancel");
        });
        it("uses current_phase when autopilot phase is missing in cjs script", () => {
            const sessionId = "autopilot-current-phase-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                current_phase: "execution",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.decision).toBe("block");
            expect(String(output.reason || "")).toContain("[AUTOPILOT - Phase: execution]");
            expect(String(output.reason || "")).not.toContain("unspecified");
        });
        it("allows terminal current_phase-only autopilot state in cjs script", () => {
            const sessionId = "autopilot-current-phase-complete-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                current_phase: "complete",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("cleans orphaned unspecified autopilot routing echo state instead of reinforcing in cjs script", () => {
            const sessionId = "autopilot-routing-echo-orphan-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const autopilotPath = join(sessionDir, "autopilot-state.json");
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(autopilotPath, JSON.stringify({
                active: true,
                originalIdea: "[MAGIC KEYWORD: AUTOPILOT]",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                reinforcement_count: 0,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(existsSync(autopilotPath)).toBe(false);
        });
        it("cleans slash autopilot execute routing echo state instead of reinforcing in cjs script", () => {
            const sessionId = "autopilot-slash-routing-echo-orphan-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const autopilotPath = join(sessionDir, "autopilot-state.json");
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(autopilotPath, JSON.stringify({
                active: true,
                original_prompt: "/oh-my-claudecode:autopilot execute",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                reinforcement_count: 0,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(existsSync(autopilotPath)).toBe(false);
        });
        it("cleans expired autopilot state armed from a sanitized pasted-echo prompt in cjs script (#4250)", () => {
            const sessionId = "autopilot-pasted-echo-sentinel-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const autopilotPath = join(sessionDir, "autopilot-state.json");
            mkdirSync(sessionDir, { recursive: true });
            const armedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
            writeFileSync(autopilotPath, JSON.stringify({
                active: true,
                original_prompt: "(prompt omitted: pasted system echo)",
                session_id: sessionId,
                started_at: armedAt,
                last_checked_at: armedAt,
                reinforcement_count: 14,
                awaiting_confirmation: true,
                awaiting_confirmation_set_at: armedAt,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(existsSync(autopilotPath)).toBe(false);
        });
        it("does not clear slash autopilot state once a real phase is present in cjs script", () => {
            const sessionId = "autopilot-slash-active-phase-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const autopilotPath = join(sessionDir, "autopilot-state.json");
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(autopilotPath, JSON.stringify({
                active: true,
                phase: "expansion",
                original_prompt: "/oh-my-claudecode:autopilot execute",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                reinforcement_count: 0,
                project_path: tempDir,
            }));
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.decision).toBe("block");
            expect(existsSync(autopilotPath)).toBe(true);
        });
        it("ignores legacy local state when OMC_STATE_DIR is set", () => {
            const sessionId = "legacy-local-cjs";
            const localSessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            writePendingTodo(tempDir, "Finish centralized-only task");
            mkdirSync(localSessionDir, { recursive: true });
            writeFileSync(join(localSessionDir, "ultrawork-state.json"), JSON.stringify({
                active: true,
                original_prompt: "Stale local task",
                session_id: sessionId,
                reinforcement_count: 0,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({ directory: tempDir, sessionId }, { OMC_STATE_DIR: join(tempDir, "centralized-state") });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("returns continue: true for authentication error stop", () => {
            const sessionId = "auth-error-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 50,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
                stop_reason: "oauth_expired",
            });
            expect(output.continue).toBe(true);
        });
        it("returns continue: true for active ralph with pending background Bash task", () => {
            const sessionId = "ralph-cjs-bg-bash-pending";
            writeActiveRalphState(tempDir, sessionId);
            writeRunningBackgroundTask(tempDir, sessionId);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(String(output.reason || "")).not.toContain("[RALPH LOOP");
        });
        it("returns continue: true for active ralph with pending scheduled wakeup", () => {
            const sessionId = "ralph-cjs-wakeup-pending";
            writeActiveRalphState(tempDir, sessionId);
            writePendingScheduledWakeup(tempDir, sessionId);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(String(output.reason || "")).not.toContain("[RALPH LOOP");
        });
        it("returns continue: true for ScheduleWakeup-triggered stop", () => {
            const sessionId = "scheduled-wakeup-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralph-state.json"), JSON.stringify({
                active: true,
                iteration: 1,
                max_iterations: 50,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
                stop_reason: "ScheduleWakeup",
            });
            expect(output.continue).toBe(true);
        });
        it("returns continue: true for active ralph with a running delegated subagent", () => {
            const sessionId = "ralph-cjs-subagent-running";
            writeActiveRalphState(tempDir, sessionId);
            writeSubagentTrackingState(tempDir, sessionId, [
                {
                    agent_id: "agent-cjs-running",
                    agent_type: "executor",
                    started_at: new Date().toISOString(),
                    parent_mode: "ralph",
                    status: "running",
                },
            ]);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            expect(String(output.reason || "")).not.toContain("[RALPH LOOP");
        });
        it("returns decision: block for active ralph when the only delegated subagent has completed", () => {
            // Negative control: a completed (non-running) subagent must NOT suppress
            // the boulder — only an in-flight one does. Proves the gate has teeth.
            const sessionId = "ralph-cjs-subagent-done";
            writeActiveRalphState(tempDir, sessionId);
            writeSubagentTrackingState(tempDir, sessionId, [
                {
                    agent_id: "agent-cjs-done",
                    agent_type: "executor",
                    started_at: new Date(Date.now() - 60_000).toISOString(),
                    completed_at: new Date().toISOString(),
                    parent_mode: "ralph",
                    status: "completed",
                },
            ]);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.decision).toBe("block");
        });
        it("returns continue: true when skill state is active but delegated subagents are still running", () => {
            const sessionId = "skill-active-subagents-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "skill-active-state.json"), JSON.stringify({
                active: true,
                skill_name: "ralplan",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                reinforcement_count: 0,
                max_reinforcements: 5,
                stale_ttl_ms: 15 * 60 * 1000,
            }));
            writeSubagentTrackingState(tempDir, sessionId, [
                {
                    agent_id: "agent-cjs-1",
                    agent_type: "explore",
                    started_at: new Date().toISOString(),
                    parent_mode: "none",
                    status: "running",
                },
            ]);
            const output = runScript({ directory: tempDir, sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            const persisted = JSON.parse(readFileSync(join(sessionDir, "skill-active-state.json"), "utf-8"));
            expect(persisted.reinforcement_count).toBe(0);
        });
        it("returns continue: true for critical transcript context when autopilot is active", () => {
            const sessionId = "autopilot-critical-context-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            const transcriptPath = join(tempDir, "transcript.jsonl");
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                phase: "execution",
                session_id: sessionId,
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
            }));
            writeTranscriptWithContext(transcriptPath, 1000, 960);
            const output = runScript({
                directory: tempDir,
                sessionId,
                transcript_path: transcriptPath,
                stop_reason: "end_turn",
            });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
        });
        it("omits cancel guidance for legacy autopilot state without a session id in cjs script", () => {
            const stateDir = join(tempDir, ".omc", "state");
            mkdirSync(stateDir, { recursive: true });
            writeFileSync(join(stateDir, "autopilot-state.json"), JSON.stringify({
                active: true,
                phase: "execution",
                reinforcement_count: 0,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
            }));
            const output = runScript({
                directory: tempDir,
            });
            expect(output.decision).toBe("block");
            expect(output.reason).toContain("AUTOPILOT");
            expect(output.reason).not.toContain('/oh-my-claudecode:cancel');
        });
        it("leaves retired ultrawork state untouched in cjs script", () => {
            const sessionId = "ulw-complete-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            const statePath = join(sessionDir, "ultrawork-state.json");
            writeFileSync(statePath, JSON.stringify({
                active: true,
                session_id: sessionId,
                reinforcement_count: 2,
                max_reinforcements: 50,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                project_path: tempDir,
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
            });
            expect(output.continue).toBe(true);
            // Retired workflows never block and never mutate their state files from
            // the stop hook; cleanup belongs to /cancel state_clear.
            const updatedState = JSON.parse(readFileSync(statePath, "utf-8"));
            expect(updatedState.active).toBe(true);
            expect(updatedState.deactivated_reason).toBeUndefined();
        });
        it("fails open for unknown Team phase in cjs script", () => {
            const sessionId = "team-phase-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "team-state.json"), JSON.stringify({
                active: true,
                session_id: sessionId,
                current_phase: "totally-unknown",
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
            });
            expect(output.continue).toBe(true);
        });
        it.each([
            [{ current_phase: "aborted" }, "ralplan-aborted-cjs"],
            [{ phase: "terminated" }, "ralplan-terminated-phase-cjs"],
            [{ status: "handoff:ralph" }, "ralplan-handoff-status-cjs"],
        ])("allows stop for terminal ralplan state in cjs script: %s", (overrides, sessionId) => {
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "ralplan-state.json"), JSON.stringify({
                active: true,
                session_id: sessionId,
                started_at: new Date().toISOString(),
                ...overrides,
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
            });
            expect(output.continue).toBe(true);
        });
        it("ignores retired ultrawork reinforcement counts in cjs script", () => {
            const sessionId = "ulw-max-reinforce-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            const statePath = join(sessionDir, "ultrawork-state.json");
            writeFileSync(statePath, JSON.stringify({
                active: true,
                session_id: sessionId,
                reinforcement_count: 51,
                max_reinforcements: 50,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                project_path: tempDir,
            }));
            mkdirSync(join(tempDir, '.claude'), { recursive: true });
            writeFileSync(join(tempDir, '.claude', 'todos.json'), JSON.stringify({
                todos: [
                    {
                        content: 'keep working',
                        status: 'pending',
                        priority: 'high'
                    }
                ]
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
            });
            // Retired mode never blocks regardless of reinforcement counts.
            expect(output.continue).toBe(true);
            const updatedState = JSON.parse(readFileSync(statePath, "utf-8"));
            expect(updatedState.active).toBe(true);
            expect(updatedState.deactivated_reason).toBeUndefined();
        });
        it("applies Team circuit breaker in cjs script", () => {
            const sessionId = "team-breaker-cjs";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "team-state.json"), JSON.stringify({
                active: true,
                session_id: sessionId,
                current_phase: "team-exec",
                reinforcement_count: 20,
                last_checked_at: new Date().toISOString(),
                started_at: new Date().toISOString(),
            }));
            // Priority 2.5 uses a separate stop-breaker file for circuit breaking
            writeFileSync(join(sessionDir, "team-pipeline-stop-breaker.json"), JSON.stringify({
                count: 21, // exceeds TEAM_PIPELINE_STOP_BLOCKER_MAX (20)
                updated_at: new Date().toISOString(),
            }));
            const output = runScript({
                directory: tempDir,
                sessionId,
            });
            expect(output.continue).toBe(true);
        });
    });
    describe("installed template persistent-mode.mjs reads the state the writers produce (#5148)", () => {
        let tempDir;
        let installRoot;
        let scriptPath;
        function runScript(input) {
            const result = execSync(`node "${scriptPath}"`, {
                encoding: "utf-8",
                timeout: 5000,
                input: JSON.stringify(input),
                env: { ...process.env, NODE_ENV: "test", CLAUDE_PLUGIN_ROOT: undefined },
            });
            const lines = result.trim().split("\n");
            return JSON.parse(lines[lines.length - 1]);
        }
        beforeEach(() => {
            tempDir = mkdtempSync(join(tmpdir(), "stop-hook-template-test-"));
            execSync("git init", { cwd: tempDir });
            delete process.env.OMC_STATE_DIR;
            // Stage the template the way the standalone installer does: template
            // hook and lib, with config-dir and state-lock taken from scripts/lib.
            installRoot = mkdtempSync(join(tmpdir(), "stop-hook-template-install-"));
            const libDir = join(installRoot, "lib");
            mkdirSync(libDir, { recursive: true });
            scriptPath = join(installRoot, "persistent-mode.mjs");
            copyFileSync(join(process.cwd(), "templates", "hooks", "persistent-mode.mjs"), scriptPath);
            for (const file of readdirSync(join(process.cwd(), "templates", "hooks", "lib"))) {
                copyFileSync(join(process.cwd(), "templates", "hooks", "lib", file), join(libDir, file));
            }
            for (const file of ["config-dir.mjs", "state-lock.mjs"]) {
                copyFileSync(join(process.cwd(), "scripts", "lib", file), join(libDir, file));
            }
        });
        afterEach(() => {
            rmSync(tempDir, { recursive: true, force: true });
            rmSync(installRoot, { recursive: true, force: true });
        });
        it("does not reinforce an active skill while a subagent tracked for this session is running", () => {
            const sessionId = "skill-active-subagents-template";
            const sessionDir = join(tempDir, ".omc", "state", "sessions", sessionId);
            mkdirSync(sessionDir, { recursive: true });
            writeFileSync(join(sessionDir, "skill-active-state.json"), JSON.stringify({
                active: true,
                skill_name: "ralplan",
                session_id: sessionId,
                started_at: new Date().toISOString(),
                last_checked_at: new Date().toISOString(),
                reinforcement_count: 0,
                max_reinforcements: 5,
                stale_ttl_ms: 15 * 60 * 1000,
            }));
            writeSubagentTrackingState(tempDir, sessionId, [
                {
                    agent_id: "agent-template-1",
                    agent_type: "explore",
                    started_at: new Date().toISOString(),
                    parent_mode: "none",
                    status: "running",
                },
            ]);
            const output = runScript({ cwd: tempDir, session_id: sessionId });
            expect(output.continue).toBe(true);
            expect(output.decision).toBeUndefined();
            const persisted = JSON.parse(readFileSync(join(sessionDir, "skill-active-state.json"), "utf-8"));
            expect(persisted.reinforcement_count).toBe(0);
        });
        it("adds retry guidance from the session-scoped tool error to the ralph continuation", () => {
            const sessionId = "ralph-tool-error-template";
            writeActiveRalphState(tempDir, sessionId);
            writeFileSync(join(tempDir, ".omc", "state", "sessions", sessionId, "last-tool-error-state.json"), JSON.stringify({
                tool_name: "Bash",
                error: "exit status 2",
                timestamp: new Date().toISOString(),
                retry_count: 1,
            }));
            const output = runScript({ cwd: tempDir, session_id: sessionId });
            expect(output.decision).toBe("block");
            expect(String(output.reason)).toContain("[TOOL ERROR - RETRY REQUIRED]");
            expect(String(output.reason)).toContain("exit status 2");
        });
    });
});
//# sourceMappingURL=stop-hook-blocking.test.js.map