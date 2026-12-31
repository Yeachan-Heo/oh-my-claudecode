// Types of lib/team-mail.mjs for the TypeScript mailbox tests. Every export is declared.

/** A message to the leader, as openLeaderQuestions and unreadLeaderReports return it. A field the message does not set is "". */
export interface LeaderMessage {
  messageId: string;
  fromWorker: string;
  body: string;
  createdAt: string;
}

/** A completed task with a result: its id and the time it completed. */
export interface FinishedResult {
  id: string;
  completedAt: string;
}

export const LEADER_WORKER: "leader-fixed";
export const TEAM_NAME: RegExp;
export const MESSAGE_ID: RegExp;

/** The parsed JSON file, or null when it is missing, unreadable or not JSON. */
export function readJson(path: string): unknown;

/** The messages of a worker's mailbox (`<worker>.json` and legacy `<worker>.jsonl`); [] when there are none. Entries are not validated. */
export function readMailboxMessages(jsonPath: string): unknown[];

/** The first of the alias fields that is a non-empty string, trimmed; "" when none is set. */
export function field(message: Record<string, unknown>, ...names: string[]): string;

/** Whether a mailbox message is already delivered. */
export function isDelivered(message: Record<string, unknown>): boolean;

/** The `omc` prefix of a worker-facing command: `omc` on PATH, else the plugin bridge when CLAUDE_PLUGIN_ROOT is set. */
export function omcPrefix(env: NodeJS.ProcessEnv): "omc" | 'node "$CLAUDE_PLUGIN_ROOT"/bridge/cli.cjs';

/** The command that marks one message of the leader delivered. */
export function clearCommand(prefix: string, team: string, messageId: string): string;

/** The kind of a message: a valid `kind`, else `ack` when the body starts with ACK, else `report`. */
export function messageKind(message: Record<string, unknown>): "ack" | "report" | "question";

/** The open questions to the leader of a team, oldest first; [] when there are none. */
export function openLeaderQuestions(omcRoot: string, team: string): LeaderMessage[];

/** The unread reports to the leader of a team, oldest first; [] when there are none. */
export function unreadLeaderReports(omcRoot: string, team: string): LeaderMessage[];

/** The completed tasks of a team with a result and a completion time, oldest first; [] when there are none. */
export function finishedResults(omcRoot: string, team: string): FinishedResult[];

/** The session that leads a team; "" when none is set. */
export function teamLeaderSession(omcRoot: string, team: string): string;
