/* global process, console, URL */
/**
 * Owner probe for `omc connectors`: a live, read-only run against the real agent-reach and gh binaries.
 *
 * Not run in CI or in a sandbox. It needs an installed Agent-Reach, a logged-in gh and network access.
 * Build the CLI first (npm run build:cli), then:
 *   OMC_CONNECTORS=1 OMC_STATE_DIR=<empty temp dir> node scripts/connectors-live-probe.mjs <github-issue-url>
 *
 * Writes only under OMC_STATE_DIR. Exits 0 when every step exits 0.
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = join(fileURLToPath(new URL('..', import.meta.url)), 'bridge', 'cli.cjs');
const issueUrl = process.argv[2];

if (!issueUrl) {
  console.error('usage: node scripts/connectors-live-probe.mjs <https://github.com/owner/repo/issues/n>');
  process.exit(2);
}
if (process.env.OMC_CONNECTORS !== '1' || !process.env.OMC_STATE_DIR) {
  console.error('set OMC_CONNECTORS=1 and OMC_STATE_DIR to an empty temporary directory');
  process.exit(2);
}

const steps = [
  ['install-check', '--json'],
  ['source-map', '--query', 'agent loop', '--json'],
  ['github-public-probe', '--url', issueUrl, '--json'],
  ['github-reply-monitor', '--issue-url', issueUrl, '--since', new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString(), '--json'],
  ['brief'],
];

let failed = 0;
for (const args of steps) {
  const run = spawnSync(process.execPath, [cli, 'connectors', ...args], { encoding: 'utf8', timeout: 120_000 });
  console.log(`$ omc connectors ${args.join(' ')} -> exit ${run.status}`);
  if (run.status === 0) {
    console.log(run.stdout.trim().slice(0, 2000));
  } else {
    failed += 1;
    console.log((run.stderr || run.stdout).trim());
  }
}
process.exit(failed === 0 ? 0 : 1);
