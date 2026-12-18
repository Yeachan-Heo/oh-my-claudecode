// Text of the task-list Stop reminder (scripts/persistent-mode.mjs). Pure: no I/O. A task is shown with its number in the list, the number
// that done, drop and start take, so the model can answer with it. Lines are cut as the task list answer cuts them (renderList).

export const STOP_REMINDERS_MAX = 3;
const ITEMS_SHOWN = 10;
const ITEM_MAX = 120;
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
