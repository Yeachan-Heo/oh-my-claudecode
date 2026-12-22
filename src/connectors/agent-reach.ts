/**
 * Runs `agent-reach doctor --json` (local state only, no network) and reads its
 * channel statuses.
 *
 * The envelope and the status values follow Agent-Reach (MIT), runtime/cli.py
 * `_mgmt` and runtime/manage.py `doctor` / `channel_status`: a JSON object
 * {schema_version, ok, action, result: {channels: [{channel, status, problems, hint?}]}, error}.
 */

import { execFile } from 'node:child_process';

export const DOCTOR_TIMEOUT_MS = 30_000;

export interface DoctorChannel {
  channel: string;
  status: string;
  problems: string[];
}

export type DoctorOutcome =
  | { kind: 'ok'; channels: DoctorChannel[] }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

function parseChannels(stdout: string): DoctorOutcome {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    payload = null;
  }
  // JSON.parse also accepts null, a number or an array: only a non-null object is an envelope.
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { kind: 'error', message: 'agent-reach doctor --json did not print a JSON object' };
  }
  const envelope = payload as { ok?: unknown; error?: { message?: unknown } | null; result?: { channels?: unknown } };
  if (envelope.ok !== true) {
    const message = typeof envelope.error?.message === 'string' ? envelope.error.message : 'doctor failed';
    return { kind: 'error', message: `agent-reach doctor --json reported: ${message}` };
  }
  const channels = envelope.result?.channels;
  if (!Array.isArray(channels)) {
    return { kind: 'error', message: 'agent-reach doctor --json has no result.channels list' };
  }
  const rows: DoctorChannel[] = [];
  for (const row of channels) {
    const { channel, status, problems } = (row ?? {}) as Record<string, unknown>;
    if (typeof channel !== 'string' || typeof status !== 'string') {
      return { kind: 'error', message: 'agent-reach doctor --json has a channel without a name or status' };
    }
    rows.push({ channel, status, problems: Array.isArray(problems) ? problems.map(String) : [] });
  }
  return { kind: 'ok', channels: rows };
}

export function runAgentReachDoctor(env: NodeJS.ProcessEnv): Promise<DoctorOutcome> {
  return new Promise((resolve) => {
    execFile(
      'agent-reach',
      ['doctor', '--json'],
      { env, timeout: DOCTOR_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
          resolve({ kind: 'missing' });
          return;
        }
        // agent-reach exits 1 with a JSON error envelope; read that envelope before giving up.
        if (stdout) {
          resolve(parseChannels(String(stdout)));
          return;
        }
        resolve({ kind: 'error', message: error ? `agent-reach doctor --json failed: ${error.message}` : 'no output' });
      },
    );
  });
}
