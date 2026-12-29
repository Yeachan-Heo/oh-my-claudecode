/**
 * Runs `agent-reach doctor --json` (local state only, no network) and reads its
 * channel statuses.
 *
 * The envelope and the status values follow Agent-Reach (MIT), runtime/cli.py
 * `_mgmt` and runtime/manage.py `doctor` / `channel_status`: a JSON object
 * {schema_version, ok, action, result: {channels: [{channel, status, problems, hint?}]}, error}.
 */
export declare const DOCTOR_TIMEOUT_MS = 30000;
export interface DoctorChannel {
    channel: string;
    status: string;
    problems: string[];
}
export type DoctorOutcome = {
    kind: 'ok';
    channels: DoctorChannel[];
} | {
    kind: 'missing';
} | {
    kind: 'error';
    message: string;
};
export declare function runAgentReachDoctor(env: NodeJS.ProcessEnv): Promise<DoctorOutcome>;
