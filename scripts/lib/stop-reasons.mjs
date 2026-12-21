/**
 * Stop reasons that no Stop hook may block: a context-limit stop (blocking it deadlocks the compaction), a user abort, and an
 * authentication error (the re-auth flow needs the stop). Shared by the Stop hooks of the plugin, which read the same payload.
 */

/**
 * Detect if stop was triggered by context-limit related reasons.
 * When context is exhausted, Claude Code needs to stop so it can compact.
 * Blocking these stops causes a deadlock: can't compact because can't stop,
 * can't continue because context is full.
 *
 * See: https://github.com/Yeachan-Heo/oh-my-claudecode/issues/213
 */
export function isContextLimitStop(data) {
  const reasons = [
    data.stop_reason,
    data.stopReason,
    data.end_turn_reason,
    data.endTurnReason,
    data.reason,
  ]
    .filter((value) => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.toLowerCase().replace(/[\s-]+/g, "_"));

  const contextPatterns = [
    "context_limit",
    "context_window",
    "context_exceeded",
    "context_full",
    "max_context",
    "token_limit",
    "max_tokens",
    "conversation_too_long",
    "input_too_long",
  ];

  return reasons.some((reason) => contextPatterns.some((p) => reason.includes(p)));
}

/**
 * Detect if stop was triggered by user abort (Ctrl+C, cancel button, etc.)
 */
export function isUserAbort(data) {
  if (data.user_requested || data.userRequested) return true;

  // Exact-match patterns: short generic words that cause false positives with .includes()
  const exactPatterns = ["aborted", "abort", "cancel", "interrupt"];
  // Substring patterns: compound words safe for .includes() matching
  const substringPatterns = [
    "user_cancel",
    "user_interrupt",
    "ctrl_c",
    "manual_stop",
  ];
  const matchesAbort = (reason) =>
    exactPatterns.some((p) => reason === p) ||
    substringPatterns.some((p) => reason.includes(p));

  if (stopReasonFieldsStrict()) {
    return (
      matchesAbort(firstNormalizedStopReason(data.stop_reason, data.stopReason, data.reason)) ||
      matchesAbort(firstNormalizedStopReason(data.end_turn_reason, data.endTurnReason))
    );
  }
  return matchesAbort((data.stop_reason || data.stopReason || "").toLowerCase());
}

const AUTHENTICATION_ERROR_PATTERNS = [
  "authentication_error",
  "authentication_failed",
  "auth_error",
  "unauthorized",
  "unauthorised",
  "401",
  "403",
  "forbidden",
  "invalid_token",
  "token_invalid",
  "token_expired",
  "expired_token",
  "oauth_expired",
  "oauth_token_expired",
  "invalid_grant",
  "insufficient_scope",
];

/**
 * OMC_TODO_STOP_REASON_FIELDS=1 switches the stop-reason matching of this file and of persistent-mode.mjs to the normalised
 * fields of src/hooks/todo-continuation: hyphens and spaces become underscores, numeric values count as text, and an empty
 * field does not hide a populated one. Unset, the matching is the one of the previous release.
 */
function stopReasonFieldsStrict() {
  return process.env.OMC_TODO_STOP_REASON_FIELDS === "1";
}

function normalizeStopReason(value) {
  return value.toLowerCase().replace(/[\s-]+/g, "_");
}

function firstNormalizedStopReason(...values) {
  const value = values.find((item) => typeof item === "string" && item.trim().length > 0);
  return value ? normalizeStopReason(value) : "";
}

/**
 * The stop-reason values that the matching checks read. Unset: the stop_reason and end_turn_reason pairs, lowercased, strings
 * only. Strict: every field, numbers as text, normalised, and the generic reason field when includeGenericReason is set.
 */
export function stopReasonValues(data, includeGenericReason = false) {
  if (!stopReasonFieldsStrict()) {
    return [data.stop_reason ?? data.stopReason, data.end_turn_reason ?? data.endTurnReason]
      .filter((value) => typeof value === "string")
      .map((value) => value.toLowerCase());
  }
  return [
    data.stop_reason,
    data.stopReason,
    data.end_turn_reason,
    data.endTurnReason,
    ...(includeGenericReason ? [data.reason] : []),
  ]
    .map((value) => (typeof value === "number" ? String(value) : value))
    .filter((value) => typeof value === "string" && value.trim().length > 0)
    .map(normalizeStopReason);
}

export function isAuthenticationError(data) {
  if (stopReasonFieldsStrict()) {
    return stopReasonValues(data, false).some((value) =>
      AUTHENTICATION_ERROR_PATTERNS.some((pattern) => value.includes(pattern)),
    );
  }
  const reason = (data.stop_reason || data.stopReason || "").toLowerCase();
  const endTurnReason = (
    data.end_turn_reason ||
    data.endTurnReason ||
    ""
  ).toLowerCase();

  return AUTHENTICATION_ERROR_PATTERNS.some(
    (pattern) => reason.includes(pattern) || endTurnReason.includes(pattern),
  );
}
