import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { delimiter, join } from 'path';
import {
  buildWorkerArgv,
  clearResolvedPathCache,
  resolveValidatedBinaryPath,
  type CliAgentType,
} from '../model-contract.js';
import { installCustomProviders } from '../custom-providers.js';
import type { CustomProviderName } from '../providers.js';

const mycli = 'mycli' as CustomProviderName as CliAgentType;
const config = { teamName: 'team', workerName: 'worker-1', cwd: '/tmp' };

function fakeBinary(dir: string): void {
  const path = join(dir, 'mycli');
  writeFileSync(path, '#!/bin/sh\necho mycli\n');
  chmodSync(path, 0o755);
}

describe('custom provider binary trust', () => {
  let savedPath: string | undefined;
  let fakeDirs: string[] = [];

  beforeEach(() => {
    savedPath = process.env.PATH;
    clearResolvedPathCache();
    installCustomProviders({ mycli: { binary: 'mycli' } });
  });

  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    clearResolvedPathCache();
    installCustomProviders({});
    for (const dir of fakeDirs) rmSync(dir, { recursive: true, force: true });
    fakeDirs = [];
  });

  it('refuses a custom binary that resolves to a temporary directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-custom-provider-'));
    fakeDirs.push(dir);
    fakeBinary(dir);
    process.env.PATH = `${dir}${delimiter}${savedPath ?? ''}`;

    expect(() => resolveValidatedBinaryPath(mycli)).toThrow('untrusted location');
    expect(() => buildWorkerArgv(mycli, config)).toThrow('untrusted location');
  });

  it('launches a custom binary from a directory outside the untrusted list', () => {
    // Outside the checkout and outside the untrusted list, whatever directory the suite runs from.
    const dir = mkdtempSync(join(homedir(), '.omc-provider-trust-'));
    fakeDirs.push(dir);
    fakeBinary(dir);
    process.env.PATH = `${dir}${delimiter}${savedPath ?? ''}`;

    const [binary] = buildWorkerArgv(mycli, config);
    expect(binary).toBe(join(dir, 'mycli'));
  });

  it('reports a custom binary that is not on PATH as not found', () => {
    process.env.PATH = '/nonexistent-omc-dir';
    expect(() => buildWorkerArgv(mycli, config)).toThrow("CLI binary 'mycli' not found in PATH");
  });
});
