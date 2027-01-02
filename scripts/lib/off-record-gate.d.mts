/**
 * Off-record sessions (scripts/lib/off-record-gate.mjs). The switch is OMC_OFF_RECORD=1, or OMC_MEMORY=1 when OMC_OFF_RECORD is unset.
 */

/** Whether the off-record switch is on. */
export function offRecordSwitchOn(env?: Record<string, string | undefined>): boolean;

/** The record command of the prompt's first line ("off", "on", "no-recall", "help"), else null; rest is the prompt text after it. */
export function parseRecordSwitch(prompt: unknown): { command: "off" | "on" | "no-recall" | "help" | null; rest: string };

/** Whether the first line of the prompt is the no-recall command. */
export function isNoRecallPrompt(prompt: unknown): boolean;

/** "off" or "on" when the first line of the prompt is the switch command, else undefined. */
export function offRecordCommand(prompt: unknown): "off" | "on" | undefined;

/** True when the first line starts like the off-record command but is not it (`omc: off-record.`, `omc: off-record please`). */
export function offRecordNearMiss(prompt: unknown): boolean;

/** The marker file of a session, or undefined when no session id or no home directory is known. */
export function offRecordMarkerPath(sessionId: string | undefined, env?: Record<string, string | undefined>): string | undefined;

/** Whether the session's marker file exists, whatever the switch says. */
export function offRecordMarkerExists(sessionId: string | undefined, env?: Record<string, string | undefined>): boolean;

/** Synchronous egress check: the switch is on and the session's marker exists. */
export function offRecordMarkedSync(sessionId: string | undefined, env?: Record<string, string | undefined>): boolean;

/** Whether the session was ever switched off-record: its trace or its marker stands, whatever the switch says now. */
export function offRecordEverSync(sessionId: string | undefined, env?: Record<string, string | undefined>): boolean;

/** Write the session's trace and marker (off), or remove the marker (on). Returns true when the marker now stands as asked. */
export function setOffRecord(
  input: { sessionId: string | undefined; offRecord: boolean },
  env?: Record<string, string | undefined>,
): boolean;

/** Whether an off-record session refuses the tool, by its name without the `mcp__<server>__` prefix. */
export function isOffRecordEgressTool(name: string): boolean;

/** Whether an event of this session must send nothing. */
export function isOffRecordEgress(
  input: { sessionId: string | undefined; prompt?: unknown },
  env?: Record<string, string | undefined>,
): boolean;
