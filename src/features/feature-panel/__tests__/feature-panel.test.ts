import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FEATURE_REGISTRY, buildRegistry, variableOf } from '../registry.js';
import { featureStatuses, listFeatures, setFeature } from '../panel.js';
import type { FeatureEntry, GroupFile } from '../types.js';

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

function sampleFeature(id: string, env: string | undefined): FeatureEntry {
  return {
    id,
    group: 'code',
    title: id,
    summary: id,
    switch: env === undefined ? { kind: 'manual', howTo: 'set it by hand' } : { kind: 'env', env, on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  };
}

const sampleFiles = (features: FeatureEntry[]): GroupFile[] => [{ features, settings: [], internal: [] }];

interface EnvSample {
  id: string;
  env: string;
  on: string;
  off: string;
}

/** Env switches of the registry that the CLI can write: no reader, and shown in a session or both. */
function envSamples(count: number): EnvSample[] {
  const samples: EnvSample[] = [];
  for (const feature of FEATURE_REGISTRY) {
    const sw = feature.switch;
    if (sw.kind !== 'env' || feature.reader !== undefined || feature.surface === 'cli') continue;
    samples.push({ id: feature.id, env: sw.env, on: sw.on, off: sw.off });
    if (samples.length === count) return samples;
  }
  throw new Error(`the registry needs ${count} env switches without a reader`);
}

describe('feature registry', () => {
  it('names only switches that production code reads as literals in src/ or scripts/', () => {
    const sources = ['src', 'scripts']
      .flatMap((dir) => productionFiles(join(REPO_ROOT, dir)))
      .map((file) => readFileSync(file, 'utf8'));
    for (const feature of FEATURE_REGISTRY) {
      const env = variableOf(feature.switch);
      if (env === undefined) {
        // A command or a manual switch may name no variable; an env or list switch must name one, so it is never searched as "undefined".
        if (feature.switch.kind === 'env' || feature.switch.kind === 'list') {
          throw new Error(`${feature.id}: the switch names no variable`);
        }
        continue;
      }
      const literal = new RegExp(`\\b${env}\\b`);
      expect(sources.some((text) => literal.test(text)), env).toBe(true);
    }
  }, 120_000);

  it('has unique ids, and distinct on and off values for each env switch', () => {
    expect(new Set(FEATURE_REGISTRY.map((feature) => feature.id)).size).toBe(FEATURE_REGISTRY.length);
    for (const feature of FEATURE_REGISTRY) {
      if (feature.switch.kind === 'env') expect(feature.switch.on).not.toBe(feature.switch.off);
    }
  });

  it('refuses a duplicate feature id, naming it', () => {
    expect(() => buildRegistry(sampleFiles([sampleFeature('a', 'OMC_A'), sampleFeature('a', 'OMC_B')]))).toThrow(
      'duplicate feature id: a',
    );
  });

  it('refuses a duplicate variable, naming both owners, but allows list items that share one', () => {
    expect(() => buildRegistry(sampleFiles([sampleFeature('a', 'OMC_A'), sampleFeature('b', 'OMC_A')]))).toThrow(
      'duplicate variable OMC_A: feature a and feature b both use it',
    );
    const list = (id: string, item: string): FeatureEntry => ({
      ...sampleFeature(id, undefined),
      switch: { kind: 'list', env: 'OMC_ENABLE_TOOLS', item },
    });
    expect(buildRegistry(sampleFiles([list('t-a', 'a'), list('t-b', 'b')])).features).toHaveLength(2);
  });
});

describe('omc features', () => {
  let home: string;
  let config: string;
  let settings: string;
  let saved: string | undefined;
  let savedOmc: Record<string, string>;
  let first: EnvSample;
  let second: EnvSample;

  beforeEach(() => {
    // The panel also reads the shell: the variables of the developer's shell must not change what these tests see.
    savedOmc = {};
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('OMC_')) {
        savedOmc[name] = process.env[name] ?? '';
        delete process.env[name];
      }
    }
    home = mkdtempSync(join(tmpdir(), 'omc-feature-panel-'));
    config = join(home, 'claude');
    mkdirSync(config, { recursive: true });
    settings = join(config, 'settings.json');
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
    [first, second] = envSamples(2);
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    for (const name of Object.keys(process.env)) {
      if (name.startsWith('OMC_')) delete process.env[name];
    }
    Object.assign(process.env, savedOmc);
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const stateOf = (id: string) => featureStatuses().find((status) => status.id === id)?.state;

  it('enables a feature on a fresh install and reads the new state on the next call', async () => {
    expect(await setFeature(first.id, true)).toEqual({
      exitCode: 0,
      output: `${first.id}: on. A change applies to the next Claude Code session.`,
    });
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [first.env]: first.on } });
    expect(stateOf(first.id)).toBe('on');
    expect(stateOf(second.id)).toBe('not set');
  });

  it('keeps the other keys of settings.json and copies the file once before the first change', async () => {
    const before = JSON.stringify({ theme: 'dark', env: { OTHER: 'x' }, hooks: { Stop: [] } }, null, 2);
    writeFileSync(settings, before);

    expect((await setFeature(first.id, true)).exitCode).toBe(0);
    expect((await setFeature(second.id, true)).exitCode).toBe(0);
    expect((await setFeature(second.id, false)).exitCode).toBe(0);

    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({
      theme: 'dark',
      env: { OTHER: 'x', [first.env]: first.on, [second.env]: second.off },
      hooks: { Stop: [] },
    });
    expect(readFileSync(`${settings}.bak`, 'utf8')).toBe(before);
  });

  it('disables a feature that was on, and reports a value that is already set', async () => {
    await setFeature(first.id, true);
    expect((await setFeature(first.id, false)).output).toBe(
      `${first.id}: off. A change applies to the next Claude Code session.`,
    );
    expect(stateOf(first.id)).toBe('off');
    const bytes = readFileSync(settings, 'utf8');
    expect(await setFeature(first.id, false)).toEqual({ exitCode: 0, output: `${first.id}: already off` });
    expect(readFileSync(settings, 'utf8')).toBe(bytes);
  });

  it('refuses a value the registry does not know, unless --force replaces it', async () => {
    writeFileSync(settings, JSON.stringify({ env: { [first.env]: 'yes' } }));

    const refused = await setFeature(first.id, true);
    expect(refused.exitCode).toBe(2);
    expect(refused.output).toContain('set to another value');
    expect(refused.output).not.toContain('yes');
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ env: { [first.env]: 'yes' } });
    expect(stateOf(first.id)).toBe('other');

    expect((await setFeature(first.id, true, { force: true })).exitCode).toBe(0);
    expect(stateOf(first.id)).toBe('on');
  });

  it('refuses a settings.json it cannot read and leaves the file as it was', async () => {
    const broken = '{ "env": { "OTHER": "x" ';
    writeFileSync(settings, broken);

    expect((await setFeature(first.id, true)).exitCode).toBe(1);
    expect(listFeatures().exitCode).toBe(1);
    expect(readFileSync(settings, 'utf8')).toBe(broken);
    expect(existsSync(`${settings}.bak`)).toBe(false);
  });

  it('a broken settings.json gives the fixed sentence and never its text', async () => {
    writeFileSync(settings, `{ "env": { "${first.env}": "INVENTED-TOKEN-41" `);

    const listed = listFeatures();
    expect(listed).toEqual({ exitCode: 1, output: `settings.json is not valid JSON: ${settings}` });
    expect(listFeatures({ json: true }).output).not.toContain('INVENTED-TOKEN-41');
    const changed = await setFeature(first.id, true);
    expect(changed).toEqual({ exitCode: 1, output: `settings.json is not valid JSON: ${settings}` });
  });

  it('a conflict never prints the value the user set by hand', async () => {
    writeFileSync(settings, JSON.stringify({ env: { [first.env]: 'INVENTED-TOKEN-41' } }));

    const refused = await setFeature(first.id, true);
    expect(refused.exitCode).toBe(2);
    expect(refused.output).not.toContain('INVENTED-TOKEN-41');
    expect(listFeatures().output).not.toContain('INVENTED-TOKEN-41');
    expect(listFeatures().output).toMatch(new RegExp(`${first.id}\\s+other\\s`));
    expect(listFeatures({ json: true }).output).not.toContain('INVENTED-TOKEN-41');
  });

  it('writes through a symlinked settings.json and keeps the link', { skip: process.platform === 'win32' }, async () => {
    const dotfiles = join(home, 'dotfiles');
    mkdirSync(dotfiles, { recursive: true });
    const target = join(dotfiles, 'settings.json');
    writeFileSync(target, '{\n  "theme": "dark"\n}\n');
    symlinkSync(target, settings);

    expect((await setFeature(first.id, true)).exitCode).toBe(0);
    expect(lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ theme: 'dark', env: { [first.env]: first.on } });
  });

  it('refuses an unknown feature id without writing anything', async () => {
    expect(await setFeature('no-such-feature', true)).toEqual({
      exitCode: 2,
      output: 'unknown feature: no-such-feature; list them with: omc features list',
    });
    expect(existsSync(settings)).toBe(false);
  });

  it('lists every registry feature with its state, as text and as JSON', async () => {
    await setFeature(first.id, true);
    const text = listFeatures();
    expect(text.exitCode).toBe(0);
    for (const feature of FEATURE_REGISTRY) expect(text.output).toContain(feature.id);
    expect(text.output).toMatch(new RegExp(`${first.id}\\s+on\\s`));

    const json = JSON.parse(listFeatures({ json: true }).output) as { features: Array<{ id: string; state: string }> };
    expect(json.features.map((feature) => feature.id)).toEqual(FEATURE_REGISTRY.map((feature) => feature.id));
    expect(json.features.find((feature) => feature.id === first.id)?.state).toBe('on');
    for (const feature of json.features) expect(['on', 'off', 'not set', 'other']).toContain(feature.state);
  });
});
