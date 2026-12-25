import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTAINED_FS_REPAIR_COMMAND } from '../../graph/runtime/native-contained-fs.js';
import { ensureContainedFsAddon } from '../contained-fs-addon.js';

describe('ensureContainedFsAddon', () => {
  let root = '';
  let runLog = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-contained-fs-addon-'));
    mkdirSync(join(root, 'scripts'), { recursive: true });
    runLog = join(root, 'runs.log');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // Stands in for scripts/postinstall-contained-fs.mjs: records each run, then applies the given tail.
  function writeBuildScript(tail: string): void {
    writeFileSync(
      join(root, 'scripts', 'postinstall-contained-fs.mjs'),
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(runLog)}, 'run\\n');\n${tail}`,
    );
  }

  function runs(): number {
    return existsSync(runLog) ? readFileSync(runLog, 'utf-8').split('\n').filter(Boolean).length : 0;
  }

  it('runs the postinstall script once on darwin when the addon is missing', () => {
    writeBuildScript('');
    const logs: string[] = [];

    ensureContainedFsAddon(root, (message) => logs.push(message), 'darwin', 'arm64');

    expect(runs()).toBe(1);
    expect(logs).toEqual([]);
  });

  it('does not run the script when the addon is already built', () => {
    writeBuildScript('');
    mkdirSync(join(root, 'native'));
    writeFileSync(join(root, 'native', 'contained-fs-darwin-arm64.node'), '');

    ensureContainedFsAddon(root, () => {}, 'darwin', 'arm64');

    expect(runs()).toBe(0);
  });

  it('does nothing off darwin', () => {
    writeBuildScript('');

    ensureContainedFsAddon(root, () => {}, 'linux', 'x64');

    expect(runs()).toBe(0);
  });

  it('a failed build is reported with the repair command and does not throw', () => {
    writeBuildScript('process.exit(3);\n');
    const logs: string[] = [];

    expect(() => ensureContainedFsAddon(root, (message) => logs.push(message), 'darwin', 'arm64')).not.toThrow();

    expect(runs()).toBe(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(CONTAINED_FS_REPAIR_COMMAND);
  });
});
