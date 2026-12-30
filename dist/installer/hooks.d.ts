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
/** Check if running on Windows */
export declare function isWindows(): boolean;
/**
 * Search mode message
 * Ported from oh-my-opencode's keyword-detector
 */
export declare const SEARCH_MESSAGE = "<search-mode>\nMAXIMIZE SEARCH EFFORT. Launch multiple background agents IN PARALLEL:\n- explore agents (codebase patterns, file structures)\n- document-specialist agents (remote repos, official docs, GitHub examples)\nPlus direct tools: Grep, Glob\nNEVER stop at first result - be exhaustive.\n</search-mode>\n\n---\n\n";
/**
 * Analyze mode message
 * Ported from oh-my-opencode's keyword-detector
 */
export declare const ANALYZE_MESSAGE = "<analyze-mode>\nANALYSIS MODE. Gather context before diving deep:\n\nCONTEXT GATHERING (parallel):\n- 1-2 explore agents (codebase patterns, implementations)\n- 1-2 document-specialist agents (if external library involved)\n- Direct tools: Grep, Glob, LSP for targeted searches\n\nIF COMPLEX (architecture, multi-system, debugging after 2+ failures):\n- Consult architect agent for strategic guidance\n\nSYNTHESIZE findings before proceeding.\n</analyze-mode>\n\n---\n\n";
/**
 * Code review mode message
 * Replaces skills/code-review/SKILL.md after skill deletion
 */
export declare const CODE_REVIEW_MESSAGE = "<code-review-mode>\n[CODE REVIEW MODE ACTIVATED]\nPerform a comprehensive code review of the relevant changes or target area. Focus on correctness, maintainability, edge cases, regressions, and test adequacy before recommending changes.\n</code-review-mode>\n\n---\n\n";
/**
 * Security review mode message
 * Replaces skills/security-review/SKILL.md after skill deletion
 */
export declare const SECURITY_REVIEW_MESSAGE = "<security-review-mode>\n[SECURITY REVIEW MODE ACTIVATED]\nPerform a focused security review of the relevant changes or target area. Check trust boundaries, auth/authz, data exposure, input validation, command/file access, secrets handling, and escalation risks before recommending changes.\n</security-review-mode>\n\n---\n\n";
/**
 * TDD mode message
 * Replaces skills/tdd/SKILL.md after skill deletion
 */
export declare const TDD_MESSAGE = "<tdd-mode>\n[TDD MODE ACTIVATED]\n\nTHE IRON LAW: NO PRODUCTION CODE WITHOUT A FAILING TEST FIRST.\nWrite code before test? DELETE IT. Start over. No exceptions.\n\nRED-GREEN-REFACTOR CYCLE:\n1. RED: Write failing test for NEXT functionality. Run it - MUST FAIL.\n2. GREEN: Write ONLY enough code to pass. No extras. Run test - MUST PASS.\n3. REFACTOR: Clean up. Run tests after EVERY change. Must stay green.\n4. REPEAT with next failing test.\n\nENFORCEMENT:\n- Code written before test \u2192 STOP. Delete code. Write test first.\n- Test passes on first run \u2192 Test is wrong. Fix it to fail first.\n- Multiple features in one cycle \u2192 STOP. One test, one feature.\n\nDelegate to test-engineer agent for test strategy. The discipline IS the value.\n</tdd-mode>\n\n---\n\n";
/**
 * Todo continuation prompt
 * Ported from oh-my-opencode's todo-continuation-enforcer
 */
export declare const TODO_CONTINUATION_PROMPT = "[SYSTEM REMINDER - TODO CONTINUATION]\n\nIncomplete tasks remain in your todo list. Continue working on the next pending task.\n\n- Proceed without asking for permission\n- Mark each task complete when finished\n- Do not stop until all tasks are done";
/**
 * Ralph mode message - injected when ralph keyword detected
 */
export declare const RALPH_MESSAGE = "[RALPH MODE ACTIVATED]\n\nRalph mode persists until the requested work is verified complete. Follow these rules:\n\n### Execution\n- Work through every remaining requirement\n- Delegate independent specialist work when it improves correctness\n- Keep the durable Ralph state aligned with actual progress\n\n### Completion Requirements\n- Verify ALL requirements from the original task are met\n- Architect verification is MANDATORY before claiming completion\n- When FULLY complete, run `/oh-my-claudecode:cancel` to cleanly exit and clean up state files\n\nContinue working until the task is truly done.\n";
/**
 * Prompt translation message - injected when non-English input detected
 * Reminds users to write prompts in English for consistent agent routing
 */
export declare const PROMPT_TRANSLATION_MESSAGE = "[PROMPT TRANSLATION] Non-English input detected.\nWhen delegating via Task(), write prompt arguments in English for consistent agent routing.\nRespond to the user in their original language.\n";
/**
 * Settings.json hooks configuration for Node.js (Cross-platform)
 * Uses node to run .mjs scripts directly
 */
export declare const HOOKS_SETTINGS_CONFIG_NODE: {
    hooks: {
        UserPromptSubmit: {
            hooks: {
                type: "command";
                command: string;
            }[];
        }[];
        UserPromptExpansion: {
            hooks: {
                type: "command";
                command: string;
            }[];
        }[];
        SessionStart: {
            hooks: {
                type: "command";
                command: string;
            }[];
        }[];
        PreToolUse: {
            hooks: {
                type: "command";
                command: string;
            }[];
        }[];
        PostToolUse: {
            hooks: {
                type: "command";
                command: string;
            }[];
        }[];
        PostToolUseFailure: {
            hooks: {
                type: "command";
                command: string;
            }[];
        }[];
        Stop: {
            hooks: {
                type: "command";
                command: string;
            }[];
        }[];
        SessionEnd: {
            hooks: {
                type: "command";
                command: string;
                async: true;
            }[];
        }[];
    };
};
/**
 * Get the hooks settings config (Node.js only).
 *
 * @deprecated Hooks are now delivered via the plugin's hooks/hooks.json.
 * settings.json hook entries are no longer written by the installer.
 * Kept for test compatibility only.
 */
export declare function getHooksSettingsConfig(): typeof HOOKS_SETTINGS_CONFIG_NODE;
