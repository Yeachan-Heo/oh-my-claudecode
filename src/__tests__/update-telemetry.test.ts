import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildEvent,
  getInstallId,
  isTelemetryEnabled,
} from '../../scripts/lib/update-telemetry.mjs';

const MODULE_URL = pathToFileURL(join(__dirname, '..', '..', 'scripts', 'lib', 'update-telemetry.mjs')).href;
const NODE = process.execPath;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENV_NAMES = ['OMC_HOME', 'XDG_STATE_HOME', 'CLAUDE_CONFIG_DIR', 'OMC_DISABLE_TELEMETRY', 'OMC_TELEMETRY_URL'] as const;

describe('update telemetry event model', () => {
  let tempDir: string;
  let configDir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'omc-update-telemetry-'));
    configDir = join(tempDir, 'claude');
    mkdirSync(configDir, { recursive: true });
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    process.env.OMC_HOME = join(tempDir, 'omc-home');
    process.env.CLAUDE_CONFIG_DIR = configDir;
  });

  afterEach(() => {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  const installId = '6f1c2a4e-9b7d-4c3e-8a1f-2d5e7b9c0a11';

  it('keeps only the allowlisted fields and drops every other key', () => {
    const event = buildEvent({
      event: 'update_check_completed',
      installId,
      result: 'available',
      installMethod: 'npm',
      occurredAt: '2026-12-18T10:00:00.000Z',
      channel: 'stable',
    });

    expect(event).toEqual({
      schemaVersion: 1,
      event: 'update_check_completed',
      installId,
      occurredAt: '2026-12-18T10:00:00.000Z',
      result: 'available',
      installMethod: 'npm',
    });
    expect(event).not.toHaveProperty('channel');
  });

  it('returns null when any key matches the forbidden pattern', () => {
    expect(buildEvent({ event: 'update_check_started', installId, installMethod: 'npm', path: '/x' })).toBeNull();
  });

  it('accepts installMethod script and rejects a value outside the OMC set', () => {
    expect(buildEvent({ event: 'update_check_started', installId, installMethod: 'script' })).not.toBeNull();
    expect(buildEvent({ event: 'update_check_started', installId, installMethod: 'bun' })).toBeNull();
  });

  it('rejects an unknown event name, an unknown result and a malformed install ID', () => {
    expect(buildEvent({ event: 'update_started', installId, installMethod: 'npm' })).toBeNull();
    expect(buildEvent({ event: 'update_install_failed', installId, result: 'skipped', installMethod: 'npm' })).toBeNull();
    expect(buildEvent({ event: 'update_check_started', installId: 'not-a-uuid', installMethod: 'npm' })).toBeNull();
  });

  it('creates one random UUID v4 under the global state root and returns it on later calls', () => {
    const first = getInstallId();

    expect(first).toMatch(UUID_V4);
    expect(existsSync(join(process.env.OMC_HOME as string, 'state', 'telemetry-install-id'))).toBe(true);
    expect(getInstallId()).toBe(first);
  });

  it('gives two concurrent processes the same install ID', async () => {
    const script = `import(${JSON.stringify(MODULE_URL)}).then((m) => process.stdout.write(m.getInstallId() ?? ''))`;
    const run = () => new Promise<string>((resolve, reject) => {
      const child = spawn(NODE, ['--input-type=module', '-e', script], { env: process.env });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', reject);
      child.on('close', () => resolve(out));
    });

    const ids = await Promise.all([run(), run(), run(), run()]);

    expect(ids[0]).toMatch(UUID_V4);
    expect(new Set(ids).size).toBe(1);
  });

  it('is disabled by default and enabled only by telemetry.enabled in the config file', () => {
    expect(isTelemetryEnabled()).toBe(false);

    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ telemetry: { enabled: true } }));
    expect(isTelemetryEnabled()).toBe(true);
  });

  it('lets OMC_DISABLE_TELEMETRY=1 win over an enabled config', () => {
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ telemetry: { enabled: true } }));
    process.env.OMC_DISABLE_TELEMETRY = '1';

    expect(isTelemetryEnabled()).toBe(false);
  });

  it('reads the config file without touching keys it does not own', () => {
    writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ telemetry: { enabled: false }, other: 1 }));

    expect(isTelemetryEnabled()).toBe(false);
    expect(JSON.parse(readFileSync(join(configDir, '.omc-config.json'), 'utf-8'))).toEqual({ telemetry: { enabled: false }, other: 1 });
  });
});
