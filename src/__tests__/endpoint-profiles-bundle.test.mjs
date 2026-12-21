/* global process, URL */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The CLI bundle statically includes the Jev config, which reaches the endpoint profile module. The committed
// bridge/cli.cjs can be stale, so the test builds the bundle from source in a temporary tree (as tests/index.test.ts
// does) and loads that build. Only the tree's own bridge/ sits beside the bundle, so a relative require from
// scripts/ that is not bundled cannot resolve.
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('bridge/cli.cjs with the endpoint profile module in its graph', () => {
  it('builds from source and loads without a module-not-found or invalid-argument error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-cli-bundle-'));
    try {
      for (const entry of ['src', 'scripts', 'node_modules']) {
        symlinkSync(join(ROOT, entry), join(dir, entry), 'junction');
      }
      copyFileSync(join(ROOT, 'package.json'), join(dir, 'package.json'));
      const build = spawnSync(process.execPath, [join(ROOT, 'scripts/build-cli.mjs')], {
        cwd: dir, encoding: 'utf8', timeout: 120000,
      });
      expect(build.status).toBe(0);
      const cli = join(dir, 'bridge', 'cli.cjs');
      expect(readFileSync(cli, 'utf8')).toContain('OMC_ENDPOINT_PROFILES_FILE');
      // OMC_CLI_SKIP_PARSE stops the bundle from running its default action (a real Claude launch) on load.
      const run = spawnSync(process.execPath, ['-e', 'require(process.argv[1])', cli], {
        encoding: 'utf8',
        env: { ...process.env, OMC_CLI_SKIP_PARSE: '1' },
        timeout: 30000,
        killSignal: 'SIGKILL',
      });
      expect(run.error).toBeUndefined();
      expect(run.stderr).not.toMatch(/MODULE_NOT_FOUND|ERR_INVALID_ARG_VALUE|Cannot find module/);
      expect({ status: run.status, signal: run.signal, stderr: run.stderr }).toMatchObject({ status: 0, signal: null });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180000);
});
