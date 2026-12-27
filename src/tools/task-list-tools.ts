/**
 * Task List Tool
 *
 * MCP tool `task_list`: the task list of this agent. Registered only when OMC_TASK_LIST=1, in the standalone registry
 * (tool-registry.ts), in the in-process server (omc-tools-server.ts) and in the public aggregate `allCustomTools` (index.ts), which
 * `omc capabilities` reads.
 * The server does not know which agent calls it, so the tool checks the shape of the call and confirms it; the PostToolUse hook
 * scripts/post-tool-verifier.mjs saves the list per agent_id.
 */

import { z } from 'zod';

const TASK_LIST_STATUSES = ['pending', 'in_progress', 'completed', 'abandoned'] as const;

const taskListArray = (value: unknown): unknown[] | null => {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.length <= TASK_LIST_JSON_MAX && value.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
};

// A list has at most TASK_LIST_MAX tasks, so a task number above that, and a list of numbers longer than that, change nothing: they are refused
// instead of accepted, since the hook would not save the call (an event over the size the reader accepts) and the answer would be a false
// "accepted", and an argument of any length would be walked.
const TASK_LIST_MAX = 50;
// A text of a task (content, note) is at most this long, and a list sent as JSON text at most TASK_LIST_JSON_MAX characters: the lengths are
// checked before a string is trimmed, parsed or masked, so a call with an enormous text is refused without being walked. The hook cuts a text
// to the same length before it masks it (RAW_TEXT_MAX in scripts/lib/jev-task-list.mjs), so a call accepted here is saved as sent.
const TASK_LIST_TEXT_MAX = 2000;
// The phase of a task is a short name of a group of tasks (the heading of the list answer): at most this long.
const TASK_LIST_PHASE_MAX = 80;
const TASK_LIST_JSON_MAX = 2 * TASK_LIST_MAX * TASK_LIST_TEXT_MAX + 10_000;

// A task number sent as text is at most this long (an integer that a number holds exactly has at most 16 digits, and a list has 50 tasks): the
// length is checked before the text is trimmed or matched, so a call with an enormous string of digits is refused without being walked.
const TASK_LIST_NUMBER_TEXT_MAX = 16;

const taskListPositive = (value: unknown): boolean => {
  const n = typeof value === 'string' && value.length <= TASK_LIST_NUMBER_TEXT_MAX && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= TASK_LIST_MAX;
};

// A task named by its text (done, drop, start) is a non-blank text of at most TASK_LIST_TEXT_MAX characters that is not digits: digits are a task
// number or nothing. The length is checked before the text is trimmed or matched. The hook matches the text to one task of the list (applyUpdate).
const taskListAddress = (value: unknown): boolean => {
  if (typeof value !== 'string' || value.length > TASK_LIST_TEXT_MAX) return false;
  const text = value.trim();
  return text !== '' && !/^\d+$/.test(text);
};

const taskListRef = (value: unknown): boolean => taskListPositive(value) || taskListAddress(value);

const taskListRefSchema = z.union([z.number().int().min(1).max(TASK_LIST_MAX), z.string().max(TASK_LIST_TEXT_MAX)]);

// The gate of a task is in the schema only with the switch of gate nodes (OMC_GRAPH_WAITS=1), which the server reads when it starts.
const taskListGate = z.object({
  type: z.enum(['timer', 'gh_run', 'gh_pr']),
  until: z.string().max(64).optional().describe('timer: ISO time the task is unblocked at'),
  id: z.string().max(18).optional().describe('gh_run: GitHub Actions run number'),
  number: z.number().int().min(1).max(2147483647).optional().describe('gh_pr: pull request number'),
}).optional().describe('Blocks the task until the event happens (a timer with a valid ISO time counts from that time); a gated task is not open work for the Stop reminder');

const taskListItem = z.object({
  content: z.string().max(TASK_LIST_TEXT_MAX).describe('One checkable result'),
  status: z.enum(TASK_LIST_STATUSES),
  note: z.string().max(TASK_LIST_TEXT_MAX).optional().describe('Task in progress: 1-2 sentences, what you are doing now and why'),
  phase: z.string().max(TASK_LIST_PHASE_MAX).optional().describe('Group the task belongs to (e.g. Auth, Verify); the list answer heads with the phase of the task in progress'),
});

const taskListSchema = {
  items: z.array(process.env.OMC_GRAPH_WAITS === '1' ? taskListItem.extend({ gate: taskListGate }) : taskListItem).optional().describe('The whole list in order; replaces the previous one'),
  advance: z.boolean().optional().describe('Complete the task in progress and start the next pending one'),
  done: z.array(taskListRefSchema).max(TASK_LIST_MAX).optional().describe('Tasks to mark completed: 1-based numbers, or the text of the task'),
  drop: z.array(taskListRefSchema).max(TASK_LIST_MAX).optional().describe('Tasks to mark abandoned: 1-based numbers, or the text of the task'),
  start: taskListRefSchema.optional().describe('Task to mark in_progress: a 1-based number, or the text of the task'),
};

type TaskListItem = { content?: unknown; status?: unknown; note?: unknown; phase?: unknown; gate?: unknown };

// A gate as the task list accepts it: a timer with its time, a run with its number, or a pull request with its number (the state is never taken from a call).
// Gates need the switch of gate nodes (OMC_GRAPH_WAITS=1): without it the list ignores them, so a gate is not a reason to refuse the list.
const gateOk = (gate: unknown): boolean => {
  if (gate === undefined || process.env.OMC_GRAPH_WAITS !== '1') return true;
  if (typeof gate !== 'object' || gate === null) return false;
  const g = gate as { type?: unknown; until?: unknown; id?: unknown; number?: unknown };
  if (g.type === 'timer') return typeof g.until === 'string' && g.until.length <= 64 && Number.isFinite(Date.parse(g.until));
  if (g.type === 'gh_run') return typeof g.id === 'string' && /^\d{1,18}$/.test(g.id);
  if (g.type === 'gh_pr') return Number.isInteger(g.number) && (g.number as number) >= 1;
  return false;
};

// An item as the schema declares it, checked here because the standalone server hands over the raw arguments: content a non-empty
// string, status one of the four, note absent or a string, phase absent or a non-empty string of at most TASK_LIST_PHASE_MAX characters.
// The PostToolUse hook (updateShape in scripts/lib/jev-task-list.mjs) applies the same rule, so a call that is accepted here is saved as sent.
const taskListItemOk = (x: TaskListItem | null | undefined): boolean =>
  !!x &&
  typeof x.content === 'string' &&
  x.content.length <= TASK_LIST_TEXT_MAX &&
  x.content.trim() !== '' &&
  TASK_LIST_STATUSES.includes(x.status as typeof TASK_LIST_STATUSES[number]) &&
  (x.note === undefined || (typeof x.note === 'string' && x.note.length <= TASK_LIST_TEXT_MAX)) &&
  (x.phase === undefined || (typeof x.phase === 'string' && x.phase.trim() !== '' && x.phase.length <= TASK_LIST_PHASE_MAX)) &&
  gateOk(x.gate);

export const taskListTool = {
  name: 'task_list',
  description: 'Task list of this agent. Send the whole list as items, or advance/done/drop/start as in update_plan. One task = one checkable result; in_progress before the work, completed after it; drop marks tasks abandoned (a task you will not do); when none is in progress, the first pending task starts by itself; the task in progress gets a note: what you are doing and why.',
  schema: taskListSchema,
  handler: async (args: unknown) => {
    const input = (args ?? {}) as Record<string, unknown>;
    const fail = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true });
    const items = input.items === undefined ? undefined : taskListArray(input.items);
    if (input.items !== undefined && (!items || items.length === 0 || items.length > 50 || !(items as TaskListItem[]).every(taskListItemOk))) {
      return fail(`items: 1-50 tasks, each with a non-empty content, a status pending, in_progress, completed or abandoned, a note that, when present, is a string of at most 2000 characters (content too), and a phase that, when present, is a non-empty string of at most 80 characters.${process.env.OMC_GRAPH_WAITS === '1' ? ' A gate that, when present, is {type: "timer", until: ISO time}, {type: "gh_run", id: run number as text} or {type: "gh_pr", number: pull request number}.' : ''}`);
    }
    const done = input.done === undefined ? undefined : taskListArray(input.done);
    if (input.done !== undefined && (!done || done.length > TASK_LIST_MAX || !done.every(taskListRef))) return fail('done: a list of at most 50 entries, each a task number from 1 to 50 or the text of a task (at most 2000 characters).');
    const drop = input.drop === undefined ? undefined : taskListArray(input.drop);
    if (input.drop !== undefined && (!drop || drop.length > TASK_LIST_MAX || !drop.every(taskListRef))) return fail('drop: a list of at most 50 entries, each a task number from 1 to 50 or the text of a task (at most 2000 characters).');
    if (input.start !== undefined && !taskListRef(input.start)) return fail('start: a task number from 1 to 50, or the text of a task (at most 2000 characters).');
    if (input.advance !== undefined && typeof input.advance !== 'boolean') return fail('advance: true or false.');
    if (!items && !done && !drop && input.start === undefined && input.advance !== true) return fail('Send items, or advance, done, drop or start.');
    // the saved list starts its first pending task when none is in progress, so that is the task named here
    const active = items
      ? (items as TaskListItem[]).find((x) => x.status === 'in_progress') ?? (items as TaskListItem[]).find((x) => x.status === 'pending')
      : undefined;
    const text = items
      ? `List accepted: ${items.length} task(s), in progress: ${active ? String(active.content).trim() : 'none'}.`
      : 'Change accepted.';
    return { content: [{ type: 'text' as const, text: text.length > 400 ? `${text.slice(0, 399)}…` : text }] };
  },
};
