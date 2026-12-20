import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The first import of the CLI module is slow on a cold cache.
describe('omc telemetry', { timeout: 30_000 }, () => {
  let tempDir: string;
  let configDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'omc-telemetry-cli-'));
    configDir = join(tempDir, 'claude');
    mkdirSync(configDir, { recursive: true });
    vi.stubEnv('HOME', tempDir);
    vi.stubEnv('USERPROFILE', tempDir);
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    vi.stubEnv('OMC_HOME', join(tempDir, 'omc-home'));
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.stubEnv('OMC_DISABLE_TELEMETRY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  /** Build a fresh CLI so the config path captured at import time follows the stubbed env. */
  async function run(...args: string[]) {
    vi.resetModules();
    const { buildProgram } = await import('../index.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    await buildProgram().parseAsync(['node', 'omc', 'telemetry', ...args]);
    return { log };
  }

  function readConfig(): Record<string, unknown> {
    return JSON.parse(readFileSync(join(configDir, '.omc-config.json'), 'utf-8'));
  }

  it('on sets telemetry.enabled and keeps every other key in the config file', async () => {
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ silentAutoUpdate: true, custom: 'keep' }));

    await run('on');

    expect(readConfig()).toEqual({ silentAutoUpdate: true, custom: 'keep', telemetry: { enabled: true } });
  });

  it('off clears enabled but keeps an endpoint that was set', async () => {
    writeFileSync(
      join(configDir, '.omc-config.json'),
      JSON.stringify({ telemetry: { enabled: true, endpoint: 'https://collector.example.com/ingest' } }),
    );

    await run('off');

    expect(readConfig()).toEqual({ telemetry: { enabled: false, endpoint: 'https://collector.example.com/ingest' } });
  });

  it('status reports disabled when nothing is configured', async () => {
    const { log } = await run('status');

    expect(log).toHaveBeenCalledWith(expect.stringContaining('disabled'));
  });

  it('status reports enabled after on', async () => {
    await run('on');
    const { log } = await run('status');

    expect(log).toHaveBeenCalledWith(expect.stringContaining('enabled'));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('disabled'));
  });

  it('status says disabled and names OMC_DISABLE_TELEMETRY when the env override wins over enabled: true', async () => {
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ telemetry: { enabled: true } }));
    vi.stubEnv('OMC_DISABLE_TELEMETRY', '1');

    const { log } = await run('status');

    expect(log).toHaveBeenCalledWith(expect.stringContaining('disabled'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('OMC_DISABLE_TELEMETRY'));
  });

  it('on exits 1 and leaves a config file that is not valid JSON byte for byte unchanged', async () => {
    const text = '{ "silentAutoUpdate": true,, }\n';
    writeFileSync(join(configDir, '.omc-config.json'), text);

    await expect(run('on')).rejects.toThrow('exit 1');
    expect(readFileSync(join(configDir, '.omc-config.json'), 'utf-8')).toBe(text);
  });

  it('rejects an unknown action with exit code 1 and writes nothing', async () => {
    await expect(run('maybe')).rejects.toThrow('exit 1');
    expect(existsSync(join(configDir, '.omc-config.json'))).toBe(false);
  });
});
