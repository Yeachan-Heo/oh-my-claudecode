/**
 * True when merging `droppedSha` again would change nothing in the leader, judged from the file contents alone. The real
 * merge can use other attributes, merge drivers and settings than the leader checkout, so none of them may count here.
 * A file the leader changed at the same lines, renamed or removed counts as not restored.
 */
export declare function leaderHasChangesOf(repoRoot: string, droppedSha: string, bases: string[], leaderSha: string): boolean;
