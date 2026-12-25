/**
 * Todo Continuation Enforcer Hook
 *
 * Prevents stopping when incomplete tasks remain in the todo list.
 * Forces the agent to continue until all tasks are marked complete.
 *
 * Ported from oh-my-opencode's todo-continuation-enforcer hook.
 */
/**
 * Validates that a session ID is safe to use in file paths.
 * Session IDs should be alphanumeric with optional hyphens and underscores.
 * This prevents path traversal attacks (e.g., "../../../etc").
 *
 * @param sessionId - The session ID to validate
 * @returns true if the session ID is safe, false otherwise
 */
export declare function isValidSessionId(sessionId: string): boolean;
export interface Todo {
    content: string;
    status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
    priority?: string;
    id?: string;
}
/**
 * Claude Code Task system task
 *
 * IMPORTANT: This interface is based on observed behavior and the TaskCreate/TaskUpdate
 * tool schema. The file structure ~/.claude/tasks/{sessionId}/{taskId}.json is inferred
 * from Claude Code's implementation and may change in future versions.
 *
 * As of 2025-01, Anthropic has not published official documentation for the Task system
 * file format. This implementation should be verified empirically when issues arise.
 *
 * @see https://docs.anthropic.com/en/docs/claude-code (check for updates)
 */
export interface Task {
    id: string;
    subject: string;
    description?: string;
    activeForm?: string;
    status: 'pending' | 'in_progress' | 'completed' | 'deleted';
    blocks?: string[];
    blockedBy?: string[];
}
/** Internal result for Task checking */
export interface TaskCheckResult {
    count: number;
    tasks: Task[];
    total: number;
}
export interface IncompleteTodosResult {
    count: number;
    todos: Todo[];
    total: number;
    source: 'task' | 'todo' | 'both' | 'none';
}
/**
 * Context from Stop hook event
 *
 * NOTE: Field names support both camelCase and snake_case variants
 * for compatibility with different Claude Code versions.
 *
 * IMPORTANT: The abort detection patterns below are assumed. Verify
 * actual stop_reason values from Claude Code before finalizing.
 */
export interface StopContext {
    /** Reason for stop (from Claude Code) - snake_case variant */
    stop_reason?: string;
    /** Reason for stop (from Claude Code) - camelCase variant */
    stopReason?: string;
    /** End turn reason (from API) - snake_case variant */
    end_turn_reason?: string;
    /** End turn reason (from API) - camelCase variant */
    endTurnReason?: string;
    /** Generic reason field from some stop-hook payloads */
    reason?: string;
    /** Whether user explicitly requested stop - snake_case variant */
    user_requested?: boolean;
    /** Whether user explicitly requested stop - camelCase variant */
    userRequested?: boolean;
    /** Prompt text (when available) */
    prompt?: string;
    /** Tool name from hook payload (snake_case) */
    tool_name?: string;
    /** Tool name from hook payload (camelCase) */
    toolName?: string;
    /** Tool input from hook payload (snake_case) */
    tool_input?: unknown;
    /** Set on the re-entry of a Stop that a continuation already blocked in this turn */
    stop_hook_active?: boolean;
    /** Tool input from hook payload (camelCase) */
    toolInput?: unknown;
    /** Transcript path from hook payload (snake_case) */
    transcript_path?: string;
    /** Transcript path from hook payload (camelCase) */
    transcriptPath?: string;
    /** Optional raw text/message fields observed in some hook payloads */
    message?: string;
    output?: string;
    response?: string;
    text?: string;
    content?: unknown;
}
/**
 * Detect Stop events that are not actual user/task stalls, but the synthetic
 * turn boundary Claude Code emits after an oversized tool result is redirected
 * to a `tool-results/*.txt` file pointer.
 */
export declare function isOversizeToolResultRedirectStop(context?: StopContext): boolean;
export interface TodoContinuationHook {
    checkIncomplete: (sessionId?: string) => Promise<IncompleteTodosResult>;
}
/**
 * Detect if stop was due to user abort (not natural completion)
 *
 * WARNING: These patterns are ASSUMED based on common conventions.
 * As of 2025-01, Anthropic's Stop hook input schema does not document
 * the exact stop_reason values. The patterns below are educated guesses:
 *
 * - user_cancel, user_interrupt: Likely user-initiated via UI
 * - ctrl_c: Terminal interrupt (Ctrl+C)
 * - manual_stop: Explicit stop button
 * - abort, cancel: Generic abort patterns
 *
 * Plain `interrupt` is intentionally NOT treated as an explicit user abort.
 * In practice it can also describe a turn interruption caused by a new user
 * message arriving during long-running tool execution (issue #2478). Those
 * interrupted turns should still allow Ralph/persistent-mode resume on the
 * next stop-hook opportunity unless stronger explicit-cancel signals exist.
 *
 * NOTE: Per official Anthropic docs, the Stop hook "Does not run if
 * the stoppage occurred due to a user interrupt." This means this
 * function may never receive user-abort contexts in practice.
 * It is kept as defensive code in case the behavior changes.
 *
 * If the hook fails to detect user aborts correctly, these patterns
 * should be updated based on observed Claude Code behavior.
 */
export declare function isUserAbort(context?: StopContext): boolean;
/**
 * Detect explicit /cancel command paths that should bypass stop-hook reinforcement.
 *
 * This is stricter than generic user-abort detection and is intended to prevent
 * re-enforcement races when the user explicitly invokes /cancel with a known
 * cancellation flag.
 */
export declare function isExplicitCancelCommand(context?: StopContext): boolean;
/**
 * Detect if stop was triggered by context-limit related reasons.
 * When context is exhausted, Claude Code needs to stop so it can compact.
 * Blocking these stops causes a deadlock: can't compact because can't stop,
 * can't continue because context is full.
 *
 * See: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/213
 */
export declare function isContextLimitStop(context?: StopContext): boolean;
/**
 * Detect if stop was triggered by rate limiting (HTTP 429 / quota exhausted).
 * When the API is rate-limited, Claude Code stops the session.
 * Blocking these stops causes an infinite retry loop: the persistent-mode hook
 * injects a continuation prompt, Claude immediately hits the rate limit again,
 * stops again, and the cycle repeats indefinitely.
 *
 * Fix for: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/777
 */
export declare function isRateLimitStop(context?: StopContext): boolean;
/**
 * Scheduled wake-up stops should not trigger persistent-mode re-enforcement.
 * Claude Code can resume `/loop` work through the native ScheduleWakeup path,
 * and stale prior-mode state must not inject continuation/cancel prompts into
 * that scheduled resume turn.
 */
export declare function isScheduledWakeupStop(context?: StopContext): boolean;
/**
 * Auth-related stop reasons that should bypass continuation re-enforcement.
 * Keep exactly 16 entries in sync with script/template variants.
 */
export declare const AUTHENTICATION_ERROR_PATTERNS: readonly ["authentication_error", "authentication_failed", "auth_error", "unauthorized", "unauthorised", "401", "403", "forbidden", "invalid_token", "token_invalid", "token_expired", "expired_token", "oauth_expired", "oauth_token_expired", "invalid_grant", "insufficient_scope"];
/**
 * Detect if stop was triggered by authentication/authorization failures.
 * Auth failures should not re-trigger persistent continuation loops.
 *
 * Fix for: issue #1308
 */
export declare function isAuthenticationError(context?: StopContext): boolean;
/**
 * Get the Task directory for a session
 *
 * NOTE: This path (~/.claude/tasks/{taskListId}/) mirrors Claude Code's task
 * store. The store identity is NOT always the session id: when the documented
 * CLAUDE_CODE_TASK_LIST_ID env override is set, Claude Code reads and writes
 * the store keyed by that id. Hook payloads carry only session_id and no
 * observable team/teammate identity field, so OmC honors exactly the
 * observable contract: the env override when set and valid, otherwise the
 * session id (the single-session default).
 *
 * Issue #3732: reading with the session id while Claude Code writes under a
 * CLAUDE_CODE_TASK_LIST_ID identity makes successful writes invisible to OmC
 * readers — the "tasks disappeared" symptom.
 */
export declare function getTaskDirectory(sessionId: string): string;
/**
 * Validates that a parsed JSON object is a valid Task.
 * Required fields: id (string), subject (string), status (string).
 */
export declare function isValidTask(data: unknown): data is Task;
/**
 * Read all Task files from a session's task directory
 */
export declare function readTaskFiles(sessionId: string): Task[];
/**
 * Check if a Task is incomplete.
 *
 * NOTE: Task system has 3 statuses (pending, in_progress, completed).
 * The TaskUpdate tool also supports 'deleted' status, but deleted task files
 * may be removed rather than marked. If a 'deleted' status is encountered,
 * we treat it as complete (not requiring continuation).
 *
 * Unlike legacy todos, Tasks do not have a 'cancelled' status. The Task system
 * uses 'deleted' for removal, which is handled by file deletion rather than
 * status change.
 */
export declare function isTaskIncomplete(task: Task): boolean;
/**
 * Check for incomplete tasks in the new Task system
 *
 * SYNC NOTICE: This function is intentionally duplicated across:
 * - templates/hooks/persistent-mode.mjs
 * - templates/hooks/stop-continuation.mjs
 * - src/hooks/todo-continuation/index.ts (as checkIncompleteTasks)
 *
 * Templates cannot import shared modules (they're standalone scripts).
 * When modifying this logic, update ALL THREE files to maintain consistency.
 */
export declare function checkIncompleteTasks(sessionId: string): TaskCheckResult;
/**
 * Check for incomplete todos in the legacy system
 */
export declare function checkLegacyTodos(sessionId?: string, directory?: string): IncompleteTodosResult;
/**
 * Check for incomplete todos/tasks across all possible locations.
 * Checks new Task system first, then falls back to legacy todos.
 *
 * Priority Logic:
 * - If Task system has incomplete items, returns Task count only (source: 'task' or 'both')
 * - The returned count reflects Tasks only because Tasks are the authoritative source
 * - Legacy todos are checked to set source='both' for informational purposes
 * - If no incomplete Tasks exist, returns legacy todo count (source: 'todo')
 *
 * NOTE ON COUNTING: Shell templates use a combined Task + Todo count for the
 * "should continue?" boolean check, which may differ from the count returned here.
 * The boolean decision (continue or not) is equivalent; only the displayed count differs.
 */
export declare function checkIncompleteTodos(sessionId?: string, directory?: string, stopContext?: StopContext): Promise<IncompleteTodosResult>;
/**
 * Create a Todo Continuation hook instance
 */
export declare function createTodoContinuationHook(directory: string): TodoContinuationHook;
/**
 * Get formatted status string for todos
 */
export declare function formatTodoStatus(result: IncompleteTodosResult): string;
/**
 * Get the next pending todo
 */
export declare function getNextPendingTodo(result: IncompleteTodosResult): Todo | null;
