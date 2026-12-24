/**
 * Task-list reminder at SubagentStop (opt-in: OMC_TASK_LIST=1 and OMC_TASK_LIST_STOP=1). An agent that stops while its own list has
 * open items is blocked once. The reason names the open items and asks for the final report again; the host sends that new reply to the
 * parent. The next Stop is released, by stop_hook_active or, when the host does not send it, by the reminder claimed for the agent.
 * Nothing here touches the tracker state: the decision is taken before processSubagentStop records the stop.
 */
import type { HookOutput, SubagentStopInput } from "./index.js";
/**
 * The block for a SubagentStop, or null when the Stop is released. Both switches are read before anything is imported, so with either
 * one off this costs nothing but two environment reads.
 */
export declare function subagentListBlock(input: SubagentStopInput): Promise<HookOutput | null>;
