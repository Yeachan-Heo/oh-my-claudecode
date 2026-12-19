/* global process, Buffer */
// Texts of the task-list notes: the Stop reminder (scripts/persistent-mode.mjs), the notice of an edit of the user (omc tasks) and the start
// notice of the first prompt (promptNotes). stopReminder is pure. A task is shown with its number in the list, the number that done, drop and
// start take, so the model can answer with it. Lines are cut as the task list answer cuts them (renderList).

import { MAIN, hookEnv, listPath, readList, renderList } from './jev-task-list.mjs';
import { readSessionModel, sessionDirFor } from './model-overlay.mjs';
import { readMarks, updateMarks } from './task-list-marks.mjs';

export const STOP_REMINDERS_MAX = 3;
const ITEMS_SHOWN = 10;
const ITEM_MAX = 120;
const EDIT_NOTE_MAX = 1300; // bytes: the notice of an edit, the list included
const EDIT_HEAD = 'The user edited the task list (omc tasks). Current list:\n';
const PICK = 'Pick one: (1) keep working on the open tasks; (2) if a task is already done, mark it: task_list done:[n], or TaskUpdate for a task with an id; '
  + '(3) if a task will not be done, drop it: task_list drop:[n], and say why. If you are waiting for the user, say so and stop.';

const itemLine = ({ n, content }) => {
  const text = `${n}. ${content}`;
  return text.length > ITEM_MAX ? `${text.slice(0, ITEM_MAX - 1)}…` : text;
};

// open: the open tasks as { n, content, status } in list order; reminder: the number of this reminder (1 to STOP_REMINDERS_MAX).
// In-progress tasks come first, as in the list answer. Returns the reason of the block.
export function stopReminder(open, reminder) {
  const count = open.length;
  const ordered = [...open.filter((x) => x.status === 'in_progress'), ...open.filter((x) => x.status !== 'in_progress')];
  const head = `[OMC TASK LIST] ${count} open task${count === 1 ? '' : 's'} (Reminder ${reminder}/${STOP_REMINDERS_MAX}).`;
  const shown = ordered.slice(0, ITEMS_SHOWN).map(itemLine);
  const more = count > ITEMS_SHOWN ? [`+${count - ITEMS_SHOWN} more`] : [];
  return [head, ...shown, ...more, PICK].join('\n');
}

const NO_NOTE = { text: '', commit() {} };
const EAGER_NOTE = '[OMC TASK LIST] This looks like multi-step work. Before the first edit, send the plan to the task_list tool, for example '
  + 'items=[{"content":"Read the auth module","status":"in_progress","note":"find the entry points"},{"content":"Refactor","status":"pending"},'
  + '{"content":"Add tests","status":"pending"}]. One task = one checkable result. Mark done:[n] right after each task. '
  + 'Skip the list for a one-step request.';
const hostNote = (tool) => `[OMC TASK LIST] This looks like multi-step work. Before the first edit, track each step with the ${tool} tool: `
  + 'one task = one checkable result. Mark each task done right after it. Skip the list for a one-step request.';

// Newest version of each family that has the host's task tools by default (cc/tools-reference.md:646), times 100: that version and older ones.
const DEFAULT_TASK_TOOLS_NEWEST = { opus: 407, sonnet: 406, haiku: 405 };

// Whether a model id names one of the models that have the task tools by default. An alias or an unknown id is not counted.
export function hasDefaultTaskTools(model) {
  const id = String(model ?? '').toLowerCase();
  const after = /(opus|sonnet|haiku)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/.exec(id);
  const before = /claude-(\d)(?:-(\d))?-(opus|sonnet|haiku)(?![a-z])/.exec(id);
  let family;
  let version;
  if (after) {
    family = after[1];
    version = Number(after[2]) * 100 + Number(after[3] ?? 0);
  } else if (before) {
    family = before[3];
    version = Number(before[1]) * 100 + Number(before[2] ?? 0);
  } else {
    return false;
  }
  return version <= DEFAULT_TASK_TOOLS_NEWEST[family];
}

// The text cut to max bytes; a character cut in half at the end is left out.
const fitBytes = (text, max) => (Buffer.byteLength(text) <= max ? text : Buffer.from(text).subarray(0, max).toString('utf8').replace(/\uFFFD$/, ''));

// The notice of an edit of the user, shown once per edit: the list as it is now, when the time of its last user edit (user_edit.ts) is not the
// one the marks of the session announced (user_edit_announced). commit() writes that mark. Off unless OMC_TASK_LIST=1; fail-open.
async function editNote(data, env) {
  try {
    if (env.OMC_TASK_LIST !== '1') return NO_NOTE;
    const logEnv = await hookEnv(data, env);
    const sessionId = data?.session_id;
    // listPath is null for a session id that is not safe: no notice then, since its mark could not be saved.
    if (!listPath(sessionId, MAIN, logEnv)) return NO_NOTE;
    const record = readList(sessionId, MAIN, logEnv);
    const edited = record?.user_edit?.ts;
    if (typeof edited !== 'string' || readMarks(sessionId, logEnv).user_edit_announced === edited) return NO_NOTE;
    const body = renderList(record);
    if (body === null) return NO_NOTE;
    return {
      text: fitBytes(`${EDIT_HEAD}${body}\n\n`, EDIT_NOTE_MAX),
      commit() { updateMarks(sessionId, logEnv, (marks) => ({ ...marks, user_edit_announced: edited })); },
    };
  } catch {
    return NO_NOTE;
  }
}

// The start notice for the first prompt of a session. Two modes, both needing no keyword (keywords 0), no plan mode, the task-list group not
// disabled, a prompt that does not end with a question or an exclamation mark, no list yet and no mark of the notice:
// - OMC_TASK_LIST=1 and OMC_TASK_LIST_EAGER=1: the notice sends the plan to task_list.
// - OMC_TASK_LIST_EAGER=native: the notice names the host's task tool (TaskCreate, or TodoWrite when CLAUDE_CODE_ENABLE_TASKS=0). It is given
//   only when CLAUDE_CODE_ENABLE_TODO_TOOLS=1 or the session model (SessionStart record) has the task tools by default. With OMC_TASK_LIST=1
//   the notice names task_list in this mode too.
// text is the notice (empty when none); commit() writes the mark, so the notice is printed once per session. Fail-open: an error gives no notice.
async function startNote(data, prompt, keywords, omcRoot, env) {
  try {
    const mode = env.OMC_TASK_LIST_EAGER;
    const taskList = env.OMC_TASK_LIST === '1';
    if (keywords !== 0 || data?.permission_mode === 'plan' || (mode !== 'native' && !(mode === '1' && taskList))) return NO_NOTE;
    const disabled = String(env.OMC_DISABLE_TOOLS || '').split(',').map((s) => s.trim().toLowerCase());
    if (disabled.includes('task-list') || /[?!]$/.test(String(prompt ?? '').trim())) return NO_NOTE;
    const logEnv = await hookEnv(data, env);
    const sessionId = data?.session_id;
    // listPath is null for a session id that is not safe: no notice then, since its mark could not be saved.
    if (!listPath(sessionId, MAIN, logEnv) || readList(sessionId, MAIN, logEnv) !== null) return NO_NOTE;
    if (readMarks(sessionId, logEnv).eager !== undefined) return NO_NOTE;
    let text = EAGER_NOTE;
    if (!taskList) {
      const hostTool = env.CLAUDE_CODE_ENABLE_TASKS === '0' ? 'TodoWrite' : 'TaskCreate';
      const modelHasTools = hasDefaultTaskTools(readSessionModel(sessionDirFor(omcRoot, sessionId)));
      if (env.CLAUDE_CODE_ENABLE_TODO_TOOLS !== '1' && !modelHasTools) return NO_NOTE;
      text = hostNote(hostTool);
    }
    return {
      text: `${text}\n\n`,
      commit() { updateMarks(sessionId, logEnv, (marks) => ({ ...marks, eager: Date.now() })); },
    };
  } catch {
    return NO_NOTE;
  }
}

// The notes of one UserPromptSubmit of the main thread, in the order they are printed: the notice of an edit of the user, then the start
// notice. text is what the hook adds (empty when none); commit() writes the mark of each notice in the text, so every notice is printed once.
export async function promptNotes(data, prompt, { keywords, omcRoot }, env = process.env) {
  const edit = await editNote(data, env);
  const start = await startNote(data, prompt, keywords, omcRoot, env);
  return { text: `${edit.text}${start.text}`, commit() { edit.commit(); start.commit(); } };
}
