/**
 * Off-record sessions (scripts/lib/off-record-gate.mjs). The switch is OMC_OFF_RECORD=1.
 */

/** Whether the off-record switch is on. */
export function offRecordSwitchOn(env?: Record<string, string | undefined>): boolean;

/** The record command of the prompt's first line ("off", "on", "no-recall", "help"), else null; rest is the prompt text after it. */
export function parseRecordSwitch(prompt: unknown): { command: "off" | "on" | "no-recall" | "help" | null; rest: string };

/** Whether the first line of the prompt is the no-recall command. */
export function isNoRecallPrompt(prompt: unknown): boolean;

/** "off" or "on" when the first line of the prompt is the switch command, else undefined. */
export function offRecordCommand(prompt: unknown): "off" | "on" | undefined;

/** The marker file of a session, or undefined when no home directory is known. */
export function offRecordMarkerPath(sessionId: string | undefined, env?: Record<string, string | undefined>): string | undefined;

/** Synchronous egress check: the switch is on and the session's marker exists. */
export function offRecordMarkedSync(sessionId: string | undefined, env?: Record<string, string | undefined>): boolean;

/** Whether the session is recorded off-record in its state file. Not gated by the switch. Never throws. */
export function isOffRecord(sessionId: string | undefined, directory: string): Promise<boolean>;

/** Record the switch for a session: state file and marker. offRecord false removes both. */
export function setOffRecord(
  input: { directory: string; sessionId: string | undefined; offRecord: boolean },
  env?: Record<string, string | undefined>,
): Promise<void>;

/** Whether an event of this session must send nothing. */
export function isOffRecordEgress(
  input: { directory: string; sessionId: string | undefined; prompt?: unknown },
  env?: Record<string, string | undefined>,
): Promise<boolean>;
