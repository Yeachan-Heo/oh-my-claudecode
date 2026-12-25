/**
 * Hook Scripts for Claude Code
 * Hook system inspired by oh-my-opencode, adapted for Claude Code's native hooks
 *
 * Claude Code hooks are configured in settings.json and run as shell commands.
 * These scripts receive JSON input via stdin and output JSON to modify behavior.
 *
 * This module provides Node.js scripts (.mjs) for cross-platform support (Windows, macOS, Linux).
 * Bash scripts were deprecated in v3.8.6 and removed in v3.9.0.
 */
import { join } from "path";
import { homedir } from "os";
import { getClaudeConfigDir } from '../utils/config-dir.js';
// =============================================================================
// CONSTANTS AND UTILITIES
// =============================================================================
/** Check if running on Windows */
export function isWindows() {
    return process.platform === "win32";
}
function normalizePath(value) {
    return value.replace(/\\/g, '/').replace(/\/+$/, '');
}
function isDefaultClaudeConfigDir() {
    return normalizePath(getClaudeConfigDir()) === normalizePath(join(homedir(), '.claude'));
}
function quoteCommandPath(path) {
    return `"${path.replace(/"/g, '\\"')}"`;
}
function buildHookCommand(filename) {
    if (isWindows()) {
        return `node ${quoteCommandPath(join(getClaudeConfigDir(), 'hooks', filename).replace(/\\/g, '/'))}`;
    }
    if (isDefaultClaudeConfigDir()) {
        return `node "\${CLAUDE_CONFIG_DIR:-$HOME/.claude}/hooks/${filename}"`;
    }
    return `node ${quoteCommandPath(join(getClaudeConfigDir(), 'hooks', filename).replace(/\\/g, '/'))}`;
}
/**
 * Search mode message
 * Ported from oh-my-opencode's keyword-detector
 */
export const SEARCH_MESSAGE = `<search-mode>
MAXIMIZE SEARCH EFFORT. Launch multiple background agents IN PARALLEL:
- explore agents (codebase patterns, file structures)
- document-specialist agents (remote repos, official docs, GitHub examples)
Plus direct tools: Grep, Glob
NEVER stop at first result - be exhaustive.
</search-mode>

---

`;
/**
 * Analyze mode message
 * Ported from oh-my-opencode's keyword-detector
 */
export const ANALYZE_MESSAGE = `<analyze-mode>
ANALYSIS MODE. Gather context before diving deep:

CONTEXT GATHERING (parallel):
- 1-2 explore agents (codebase patterns, implementations)
- 1-2 document-specialist agents (if external library involved)
- Direct tools: Grep, Glob, LSP for targeted searches

IF COMPLEX (architecture, multi-system, debugging after 2+ failures):
- Consult architect agent for strategic guidance

SYNTHESIZE findings before proceeding.
</analyze-mode>

---

`;
/**
 * Code review mode message
 * Replaces skills/code-review/SKILL.md after skill deletion
 */
export const CODE_REVIEW_MESSAGE = `<code-review-mode>
[CODE REVIEW MODE ACTIVATED]
Perform a comprehensive code review of the relevant changes or target area. Focus on correctness, maintainability, edge cases, regressions, and test adequacy before recommending changes.
</code-review-mode>

---

`;
/**
 * Security review mode message
 * Replaces skills/security-review/SKILL.md after skill deletion
 */
export const SECURITY_REVIEW_MESSAGE = `<security-review-mode>
[SECURITY REVIEW MODE ACTIVATED]
Perform a focused security review of the relevant changes or target area. Check trust boundaries, auth/authz, data exposure, input validation, command/file access, secrets handling, and escalation risks before recommending changes.
</security-review-mode>

---

`;
/**
 * TDD mode message
 * Replaces skills/tdd/SKILL.md after skill deletion
 */
export const TDD_MESSAGE = `<tdd-mode>
[TDD MODE ACTIVATED]

THE IRON LAW: NO PRODUCTION CODE WITHOUT A FAILING TEST FIRST.
Write code before test? DELETE IT. Start over. No exceptions.

RED-GREEN-REFACTOR CYCLE:
1. RED: Write failing test for NEXT functionality. Run it - MUST FAIL.
2. GREEN: Write ONLY enough code to pass. No extras. Run test - MUST PASS.
3. REFACTOR: Clean up. Run tests after EVERY change. Must stay green.
4. REPEAT with next failing test.

ENFORCEMENT:
- Code written before test → STOP. Delete code. Write test first.
- Test passes on first run → Test is wrong. Fix it to fail first.
- Multiple features in one cycle → STOP. One test, one feature.

Delegate to test-engineer agent for test strategy. The discipline IS the value.
</tdd-mode>

---

`;
/**
 * Todo continuation prompt
 * Ported from oh-my-opencode's todo-continuation-enforcer
 */
export const TODO_CONTINUATION_PROMPT = `[SYSTEM REMINDER - TODO CONTINUATION]

Incomplete tasks remain in your todo list. Continue working on the next pending task.

- Proceed without asking for permission
- Mark each task complete when finished
- Do not stop until all tasks are done`;
/**
 * Ralph mode message - injected when ralph keyword detected
 */
export const RALPH_MESSAGE = `[RALPH MODE ACTIVATED]

Ralph mode persists until the requested work is verified complete. Follow these rules:

### Execution
- Work through every remaining requirement
- Delegate independent specialist work when it improves correctness
- Keep the durable Ralph state aligned with actual progress

### Completion Requirements
- Verify ALL requirements from the original task are met
- Architect verification is MANDATORY before claiming completion
- When FULLY complete, run \`/oh-my-claudecode:cancel\` to cleanly exit and clean up state files

Continue working until the task is truly done.
`;
/**
 * Prompt translation message - injected when non-English input detected
 * Reminds users to write prompts in English for consistent agent routing
 */
export const PROMPT_TRANSLATION_MESSAGE = `[PROMPT TRANSLATION] Non-English input detected.
When delegating via Task(), write prompt arguments in English for consistent agent routing.
Respond to the user in their original language.
`;
// =============================================================================
// SETTINGS CONFIGURATION
// =============================================================================
/**
 * Settings.json hooks configuration for Node.js (Cross-platform)
 * Uses node to run .mjs scripts directly
 */
export const HOOKS_SETTINGS_CONFIG_NODE = {
    hooks: {
        UserPromptSubmit: [
            {
                hooks: [
                    {
                        type: "command",
                        command: buildHookCommand('keyword-detector.mjs'),
                    },
                ],
            },
        ],
        UserPromptExpansion: [
            {
                hooks: [
                    {
                        type: "command",
                        command: buildHookCommand('skill-state-expansion.mjs'),
                    },
                ],
            },
        ],
        SessionStart: [
            {
                hooks: [
                    {
                        type: "command",
                        command: buildHookCommand('session-start.mjs'),
                    },
                ],
            },
        ],
        PreToolUse: [
            {
                hooks: [
                    {
                        type: "command",
                        command: buildHookCommand('pre-tool-use.mjs'),
                    },
                ],
            },
        ],
        PostToolUse: [
            {
                hooks: [
                    {
                        type: "command",
                        command: buildHookCommand('post-tool-use.mjs'),
                    },
                ],
            },
        ],
        PostToolUseFailure: [
            {
                hooks: [
                    {
                        type: "command",
                        command: buildHookCommand('post-tool-use-failure.mjs'),
                    },
                ],
            },
        ],
        Stop: [
            {
                hooks: [
                    {
                        type: "command",
                        command: buildHookCommand('persistent-mode.mjs'),
                    },
                ],
            },
            {
                hooks: [
                    {
                        type: "command",
                        command: buildHookCommand('code-simplifier.mjs'),
                    },
                ],
            },
        ],
        // SessionEnd chain enqueuer (software factory third link). Must delegate to
        // the bridge (--hook=session-end) — the only entry that runs
        // processSessionEnd → planChainEnqueue. async:true per issue #3240
        // (Windows shutdown kills synchronous SessionEnd hooks).
        SessionEnd: [
            {
                hooks: [
                    {
                        type: "command",
                        command: buildHookCommand('session-end.mjs'),
                        async: true,
                    },
                ],
            },
        ],
    },
};
/**
 * Get the hooks settings config (Node.js only).
 *
 * @deprecated Hooks are now delivered via the plugin's hooks/hooks.json.
 * settings.json hook entries are no longer written by the installer.
 * Kept for test compatibility only.
 */
export function getHooksSettingsConfig() {
    return HOOKS_SETTINGS_CONFIG_NODE;
}
