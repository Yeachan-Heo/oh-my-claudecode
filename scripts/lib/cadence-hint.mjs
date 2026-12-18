//
// Long-task cadence hint for the persistent-mode Stop guard: from the recent continuations of a mode, decide whether
// the next turn should finish a whole delivery step (a story or a task-list item with its evidence) instead of
// reporting status between saves. Pure: the caller reads the transcript and the work state and passes the windows.
//
// A window is one continuation: the tool calls the turn made since the mode's previous block, and whether that work
// showed progress (a saved path, a test record, a changed work state or another progress sign of jev-progress.mjs).
//
// Three boundaries, taken from the loopx long-task cadence policy (docs/operations/long-task-cadence-policy.md,
// Apache-2.0): the effect step (one turn), the delivery step (one story with its evidence) and the authority step
// (a goal, a gate or a person). The idea only: the policy's adaptive control and shadow recommendations are not ported.
//
// NO IMPORTS, on purpose: pure JavaScript, cheap to load from any hook script.

export const CADENCE_WINDOW = 4; // the newest windows a mode keeps
export const THIN_STREAK = 2; // consecutive thin windows that ask for a delivery step

function isWindow(window) {
  return Boolean(window) && typeof window === "object" && typeof window.calls === "number" && typeof window.progress === "boolean";
}

function isThin(window) {
  return window.calls > 0 && !window.progress;
}

// The number of consecutive thin windows at the end of the series.
export function trailingThinStreak(series) {
  const windows = Array.isArray(series) ? series.filter(isWindow) : [];
  let streak = 0;
  for (let i = windows.length - 1; i >= 0 && isThin(windows[i]); i--) streak++;
  return streak;
}

// The cadence class of a series of windows (oldest first). A subagent or a gate that is open blocks the hint: the
// step waits, and the hint must not push the turn on. openTodos is the number of open task-list items, or null when
// no list is read; zero open items leave nothing to widen into.
export function cadenceHint({ series = [], openTodos = null, agentsRunning = false, gatesOpen = false } = {}) {
  if (agentsRunning || gatesOpen) {
    const codes = [];
    if (agentsRunning) codes.push("agent_running");
    if (gatesOpen) codes.push("gate_open");
    return { class: "blocked", action: "wait", level: "authority", codes };
  }
  const windows = Array.isArray(series) ? series.filter(isWindow) : [];
  const latest = windows[windows.length - 1];
  if (!latest || latest.calls === 0) return { class: "unknown", action: "keep", level: "effect", codes: ["no_data"] };
  if (latest.progress) return { class: "material_progress", action: "keep", level: "effect", codes: ["progress"] };
  if (openTodos === 0) return { class: "unknown", action: "keep", level: "effect", codes: ["no_open_items"] };
  if (trailingThinStreak(windows) < THIN_STREAK) return { class: "active_work", action: "keep", level: "effect", codes: ["first_thin_window"] };
  return { class: "thin_progress", action: "widen", level: "delivery", codes: ["thin_streak"] };
}
