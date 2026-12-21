/**
 * Shared Constants Registry
 *
 * Canonical string constants for tool categories and hook events.
 * Eliminates scattered string literals across the codebase.
 */
export declare const TOOL_CATEGORIES: {
    readonly LSP: "lsp";
    readonly AST: "ast";
    readonly PYTHON: "python";
    readonly STATE: "state";
    readonly NOTEPAD: "notepad";
    readonly MEMORY: "memory";
    readonly TRACE: "trace";
    readonly SKILLS: "skills";
    readonly INTEROP: "interop";
    readonly SHARED_MEMORY: "shared-memory";
    readonly DEEPINIT: "deepinit";
    readonly WIKI: "wiki";
    readonly TASK_LIST: "task-list";
    readonly AGENT_RESULT: "agent-result";
    readonly REPO_MAP: "repo-map";
    readonly SQLITE: "sqlite";
    readonly MERMAID: "mermaid";
    readonly ARCHIVE: "archive";
    readonly CONFLICT: "conflict";
    readonly GITHUB: "github";
    readonly TELEGRAM: "telegram";
    readonly CODEGRAPH: "codegraph";
    readonly HINDSIGHT: "hindsight";
    readonly RESEARCH: "research";
    readonly SSH: "ssh";
    readonly IMAGE: "image";
    readonly DESKTOP: "desktop";
    readonly AGENT: "agent";
    readonly ACP: "acp";
    readonly BINARY: "binary";
    readonly ARTIFACT: "artifact";
};
export type ToolCategory = typeof TOOL_CATEGORIES[keyof typeof TOOL_CATEGORIES];
export declare const HOOK_EVENTS: {
    readonly PRE_TOOL_USE: "PreToolUse";
    readonly POST_TOOL_USE: "PostToolUse";
    readonly SESSION_START: "SessionStart";
    readonly STOP: "Stop";
    readonly NOTIFICATION: "Notification";
    readonly USER_PROMPT_SUBMIT: "UserPromptSubmit";
    readonly PRE_COMPACT: "PreCompact";
};
export type HookEvent = typeof HOOK_EVENTS[keyof typeof HOOK_EVENTS];
