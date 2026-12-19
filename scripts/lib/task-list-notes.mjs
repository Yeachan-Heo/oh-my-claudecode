/* global process, Buffer */
// Texts of the task-list notes: the Stop reminder (scripts/persistent-mode.mjs), the notice of an edit of the user (omc tasks) and the start
// notice of the first prompt (promptNotes). stopReminder is pure. A task is shown with its number in the list, the number that done, drop and
// start take, so the model can answer with it. Lines are cut as the task list answer cuts them (renderList).

import { MAIN, hookEnv, listPath, readList, renderList } from './jev-task-list.mjs';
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

// The start notice for the first prompt of a session (OMC_TASK_LIST_EAGER=1): it names no mode (keywords 0), is not in plan mode, the task-list
// group is not disabled, the prompt does not end with a question or an exclamation mark, the session has no list and no mark of the notice.
// Fail-open: an error gives no notice.
async function startNote(data, prompt, keywords, env) {
  try {
    if (env.OMC_TASK_LIST_EAGER !== '1' || keywords !== 0 || data?.permission_mode === 'plan') return NO_NOTE;
    const disabled = String(env.OMC_DISABLE_TOOLS || '').split(',').map((s) => s.trim().toLowerCase());
    if (disabled.includes('task-list') || /[?!]$/.test(String(prompt ?? '').trim())) return NO_NOTE;
    const logEnv = await hookEnv(data, env);
    const sessionId = data?.session_id;
    // listPath is null for a session id that is not safe: no notice then, since its mark could not be saved.
    if (!listPath(sessionId, MAIN, logEnv) || readList(sessionId, MAIN, logEnv) !== null) return NO_NOTE;
    if (readMarks(sessionId, logEnv).eager !== undefined) return NO_NOTE;
    return {
      text: `${EAGER_NOTE}\n\n`,
      commit() { updateMarks(sessionId, logEnv, (marks) => ({ ...marks, eager: Date.now() })); },
    };
  } catch {
    return NO_NOTE;
  }
}

// The notes of one UserPromptSubmit of the main thread, in the order they are printed: the notice of an edit of the user, then the start
// notice. text is what the hook adds (empty when none); commit() writes the mark of each notice in the text, so every notice is printed once.
export async function promptNotes(data, prompt, { keywords }, env = process.env) {
  const edit = await editNote(data, env);
  const start = await startNote(data, prompt, keywords, env);
  return { text: `${edit.text}${start.text}`, commit() { edit.commit(); start.commit(); } };
}
