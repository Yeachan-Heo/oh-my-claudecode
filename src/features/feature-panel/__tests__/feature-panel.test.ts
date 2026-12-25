import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FEATURE_REGISTRY } from '../registry.js';
import { featureStatuses, listFeatures, setFeature } from '../panel.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');

// Source files of src/ and scripts/ that production code is made of: tests and this feature's own files do not count.
function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' || entry.name === 'feature-panel' ? [] : productionFiles(path);
    }
    if (entry.name.includes('.test.')) return [];
    return /\.(ts|tsx|mjs|cjs|js)$/.test(entry.name) ? [path] : [];
  });
}

describe('feature registry', () => {
  it('names only switches that production code reads as literals in src/ or scripts/', () => {
    const sources = ['src', 'scripts']
      .flatMap((dir) => productionFiles(join(REPO_ROOT, dir)))
      .map((file) => readFileSync(file, 'utf8'));
    for (const feature of FEATURE_REGISTRY) {
      const literal = new RegExp(`\\b${feature.env}\\b`);
      expect(sources.some((text) => literal.test(text)), feature.env).toBe(true);
    }
  }, 120_000);

  it('has unique ids and switches, and distinct on and off values', () => {
    expect(new Set(FEATURE_REGISTRY.map((feature) => feature.id)).size).toBe(FEATURE_REGISTRY.length);
    expect(new Set(FEATURE_REGISTRY.map((feature) => feature.env)).size).toBe(FEATURE_REGISTRY.length);
    for (const feature of FEATURE_REGISTRY) expect(feature.on).not.toBe(feature.off);
  });
});

describe('omc features', () => {
  let home: string;
  let config: string;
  let settings: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-feature-panel-'));
    config = join(home, 'claude');
    mkdirSync(config, { recursive: true });
    settings = join(config, 'settings.json');
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const stateOf = (id: string) => featureStatuses().find((status) => status.id === id)?.state;

  it('enables a feature on a fresh install and reads the new state on the next call', () => {
    expect(setFeature('auto-check', true)).toEqual({
      exitCode: 0,
      output: 'auto-check: on. A change applies to the next Claude Code session.',
    });
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_AUTO_CHECK: '1' } });
    expect(stateOf('auto-check')).toBe('on');
    expect(stateOf('recover')).toBe('not set');
  });

  it('keeps the other keys of settings.json and copies the file once before the first change', () => {
    const before = JSON.stringify({ theme: 'dark', env: { OTHER: 'x' }, hooks: { Stop: [] } }, null, 2);
    writeFileSync(settings, before);

    expect(setFeature('auto-checkpoint', true).exitCode).toBe(0);
    expect(setFeature('recover', true).exitCode).toBe(0);
    expect(setFeature('recover', false).exitCode).toBe(0);

    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({
      theme: 'dark',
      env: { OTHER: 'x', OMC_AUTO_CHECKPOINT: '1', OMC_RECOVER: '0' },
      hooks: { Stop: [] },
    });
    expect(readFileSync(`${settings}.bak`, 'utf8')).toBe(before);
  });

  it('disables a feature that was on, and reports a value that is already set', () => {
    setFeature('redact-tool-output', true);
    expect(setFeature('redact-tool-output', false).output).toBe('redact-tool-output: off. A change applies to the next Claude Code session.');
    expect(stateOf('redact-tool-output')).toBe('off');
    const bytes = readFileSync(settings, 'utf8');
    expect(setFeature('redact-tool-output', false)).toEqual({ exitCode: 0, output: 'redact-tool-output: already off' });
    expect(readFileSync(settings, 'utf8')).toBe(bytes);
  });

  it('refuses a value the registry does not know, unless --force replaces it', () => {
    writeFileSync(settings, JSON.stringify({ env: { OMC_AUTO_CHECK: 'yes' } }));

    const refused = setFeature('auto-check', true);
    expect(refused.exitCode).toBe(2);
    expect(refused.output).toContain('"yes"');
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { OMC_AUTO_CHECK: 'yes' } });
    expect(stateOf('auto-check')).toBe('other');

    expect(setFeature('auto-check', true, { force: true }).exitCode).toBe(0);
    expect(stateOf('auto-check')).toBe('on');
  });

  it('refuses a settings.json it cannot read and leaves the file as it was', () => {
    const broken = '{ "env": { "OTHER": "x" ';
    writeFileSync(settings, broken);

    expect(setFeature('auto-check', true).exitCode).toBe(1);
    expect(listFeatures().exitCode).toBe(1);
    expect(readFileSync(settings, 'utf8')).toBe(broken);
    expect(existsSync(`${settings}.bak`)).toBe(false);
  });

  it('refuses an unknown feature id without writing anything', () => {
    expect(setFeature('no-such-feature', true)).toEqual({
      exitCode: 2,
      output: 'unknown feature: no-such-feature; list them with: omc features list',
    });
    expect(existsSync(settings)).toBe(false);
  });

  it('lists every registry feature with its state, as text and as JSON', () => {
    setFeature('auto-check', true);
    const text = listFeatures();
    expect(text.exitCode).toBe(0);
    for (const feature of FEATURE_REGISTRY) expect(text.output).toContain(feature.id);
    expect(text.output).toMatch(/auto-check\s+on\s/);

    const json = JSON.parse(listFeatures({ json: true }).output) as { features: Array<{ id: string; state: string }> };
    expect(json.features.map((feature) => [feature.id, feature.state])).toEqual(
      FEATURE_REGISTRY.map((feature) => [feature.id, feature.id === 'auto-check' ? 'on' : 'not set']),
    );
  });
});
