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
    readonly JQ: "jq";
    readonly WISH: "wish";
    readonly OUTPUT: "output";
    readonly RECALL: "recall";
    readonly SQLITE: "sqlite";
    readonly MERMAID: "mermaid";
    readonly ARCHIVE: "archive";
    readonly CONFLICT: "conflict";
    readonly GITHUB: "github";
    readonly GITLAB: "gitlab";
    readonly TELEGRAM: "telegram";
    readonly CODEGRAPH: "codegraph";
    readonly SEMANTIC: "semantic";
    readonly CODE: "code";
    readonly HINDSIGHT: "hindsight";
    readonly RESEARCH: "research";
    readonly SSH: "ssh";
    readonly SSH_FILES: "ssh-files";
    readonly REMOTE: "remote";
    readonly IMAGE: "image";
    readonly PATH: "path";
    readonly GEOIP: "geoip";
    readonly REPORT_METRIC: "report-metric";
    readonly DESKTOP: "desktop";
    readonly AGENT: "agent";
    readonly ACP: "acp";
    readonly BINARY: "binary";
    readonly EDIT: "edit";
    readonly DEBUG: "debug";
    readonly PATCH: "patch";
    readonly ENCODING: "encoding";
    readonly MEMORY_DIRECTIVES: "memory-directives";
    readonly SANDBOX: "sandbox";
    readonly SANDBOX_RUN: "sandbox-run";
    readonly EFFECT: "effect";
    readonly ARTIFACT: "artifact";
    readonly X: "x";
    readonly MEDIA: "media";
    readonly CUSTOM: "custom";
    readonly DOCUMENT: "document";
    readonly SKILL_MCP: "skill-mcp";
    readonly MEM: "mem";
    readonly REVIEW: "review";
    readonly SECRETS: "secrets";
    readonly TEST_REPORT: "testreport";
    readonly WEB: "web";
    readonly OFFLOAD: "offload";
    readonly VISION: "vision";
    readonly INFO: "info";
    readonly EXT: "ext";
    readonly MEETINGS: "meetings";
    readonly TTS: "tts";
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
