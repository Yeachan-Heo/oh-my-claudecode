/**
 * OMC HUD - Todos Element
 *
 * Renders todo progress display.
 */

import type { TodoItem } from "../types.js";
import { RESET } from "../colors.js";
import { truncateToWidth } from "../../utils/string-width.js";

const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const DIM = "\x1b[2m";

/**
 * Render todo progress.
 * Returns null if no todos. Abandoned todos are left out of the count.
 *
 * Format: todos:2/5
 */
export function renderTodos(todos: TodoItem[]): string | null {
  const open = todos.filter((t) => t.status !== "abandoned");
  if (open.length === 0) {
    return null;
  }

  const completed = open.filter((t) => t.status === "completed").length;
  const total = open.length;

  // Color based on progress
  let color: string;
  const percent = (completed / total) * 100;

  if (percent >= 80) {
    color = GREEN;
  } else if (percent >= 50) {
    color = YELLOW;
  } else {
    color = CYAN;
  }

  return `todos:${color}${completed}/${total}${RESET}`;
}

/**
 * Render current in-progress todo (for full mode).
 *
 * Format: todos:2/5 (working: Implementing feature)
 */
export function renderTodosWithCurrent(todos: TodoItem[]): string | null {
  const open = todos.filter((t) => t.status !== "abandoned");
  if (open.length === 0) {
    return null;
  }

  const completed = open.filter((t) => t.status === "completed").length;
  const total = open.length;
  const inProgress = open.find((t) => t.status === "in_progress");

  // Color based on progress
  const percent = (completed / total) * 100;
  let color: string;

  if (percent >= 80) {
    color = GREEN;
  } else if (percent >= 50) {
    color = YELLOW;
  } else {
    color = CYAN;
  }

  let result = `todos:${color}${completed}/${total}${RESET}`;

  if (inProgress) {
    const activeText = inProgress.activeForm || inProgress.content || "...";
    // Use CJK-aware truncation (30 visual columns)
    const truncated = truncateToWidth(activeText, 30);
    result += ` ${DIM}(working: ${truncated})${RESET}`;
  }

  return result;
}
