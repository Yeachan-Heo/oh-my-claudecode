/* global process, URL */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The CLI bundle (bridge/cli.cjs, built by scripts/build-cli.mjs) statically includes the Jev config, which imports the
// endpoint profile module. The bundle has no scripts/ tree beside it, so loading it must not resolve any path from scripts/.
const BRIDGE_CLI = fileURLToPath(new URL('../../bridge/cli.cjs', import.meta.url));

describe('bridge/cli.cjs with the endpoint profile module in its graph', () => {
  it('loads after a build without a module-not-found or invalid-argument error', () => {
    expect(existsSync(BRIDGE_CLI)).toBe(true);
    const run = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', BRIDGE_CLI], { encoding: 'utf8' });
    expect(run.error).toBeUndefined();
    expect(run.stderr).not.toMatch(/MODULE_NOT_FOUND|ERR_INVALID_ARG_VALUE|Cannot find module/);
  });
});
