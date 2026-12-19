import { isAbnormalTermination } from "./worktree-evidence.js";
const ITEMS_SHOWN = 10;
const ITEM_MAX = 120;
function itemLine(number, content) {
    const text = `${number}. ${content}`;
    return text.length > ITEM_MAX ? `${text.slice(0, ITEM_MAX - 1)}…` : text;
}
function reasonFor(open) {
    const shown = open.slice(0, ITEMS_SHOWN);
    const lines = [
        `[OMC TASK LIST] ${open.length} open task${open.length === 1 ? "" : "s"} on your list.`,
        ...shown.map(({ number, content }) => itemLine(number, content)),
    ];
    if (open.length > shown.length)
        lines.push(`+${open.length - shown.length} more`);
    lines.push("Finish the open tasks, or mark them: task_list done:[n] for finished work, task_list drop:[n] for work you will not do. "
        + "Then repeat your full final report from the start: your next message replaces the previous one as your result.");
    return lines.join("\n");
}
/**
 * The block for a SubagentStop, or null when the Stop is released. Both switches are read before anything is imported, so with either
 * one off this costs nothing but two environment reads.
 */
export async function subagentListBlock(input) {
    if (process.env.OMC_TASK_LIST !== "1" || process.env.OMC_TASK_LIST_STOP !== "1")
        return null;
    if (typeof input.agent_id !== "string" || input.agent_id === "")
        return null;
    if (input.stop_hook_active === true)
        return null;
    if (isAbnormalTermination(input))
        return null;
    const library = await import("../../../scripts/lib/jev-task-list.mjs");
    if (library.skipped("subagent-stop"))
        return null;
    const key = library.agentKey(input);
    const { readAgentList, openListItems, taskListEnv } = await import("../../lib/task-list-read.js");
    const env = taskListEnv(input.cwd);
    const record = await readAgentList(input.cwd, input.session_id, key, env);
    const items = record?.items ?? [];
    const open = openListItems(record, input.session_id).map((item) => ({
        number: items.indexOf(item) + 1,
        content: item.content,
    }));
    if (open.length === 0)
        return null;
    const marks = await import("../../../scripts/lib/task-list-marks.mjs");
    if (!marks.claimSubagentReminder(input.session_id, key, env))
        return null;
    return { continue: true, decision: "block", reason: reasonFor(open) };
}
