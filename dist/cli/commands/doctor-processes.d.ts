/**
 * `omc doctor processes`: lists the child processes OMC recorded (council seats, language servers) and their state.
 *
 * `--stop <pid>` signals one record, and only when all of these hold at the moment of stopping:
 *   - exactly one record that is not gone has that pid (a gone record names no live process);
 *   - the record is an orphan (alive, and the process that registered it is gone);
 *   - its start identity still matches, re-read just before the signal.
 * Any doubt is a refusal with exit code 1. There is no stop-all. Windows is list-only.
 *
 * Recording is on only with OMC_PROCESS_REGISTRY=1; records written earlier are listed either way.
 */
export interface DoctorProcessesOptions {
    json?: boolean;
    /** The pid of one record to stop, exactly as typed. */
    stop?: string;
}
export interface StopResult {
    pid: string;
    outcome: 'signalled' | 'already-ended' | 'refused';
    reason: string;
}
/** Runs `omc doctor processes`; returns the exit code. Exit 1 only when a requested stop is refused. */
export declare function doctorProcessesCommand(options?: DoctorProcessesOptions): Promise<number>;
