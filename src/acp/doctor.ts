/**
 * Diagnostics for `omc acp doctor`: the adapter's --version.
 */
import { execFile } from 'node:child_process';
import type { AcpAgentSpec } from './config.js';
import { adapterEnv } from './client.js';

const PROBE_TIMEOUT_MS = 10_000;

/** First line of `<adapter> --version`, or the reason it failed. A probe that hangs is stopped after 10 s. */
export function probeAdapter(spec: AcpAgentSpec): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      spec.command,
      [...spec.args, '--version'],
      { env: adapterEnv(spec.envAllow), timeout: PROBE_TIMEOUT_MS, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const reason = stderr.trim() || error.message;
          resolve(`failed: ${reason.split('\n')[0]}`);
          return;
        }
        resolve(stdout.trim().split('\n')[0] || '(no output)');
      },
    );
  });
}
