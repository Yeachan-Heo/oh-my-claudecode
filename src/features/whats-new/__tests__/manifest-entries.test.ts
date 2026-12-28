/**
 * Keeps the hand-written whats-new manifest and the feature panel in step. Each manifest entry must match the panel entry
 * with the same variable name in env, value, summary, since, decision and requires. The manifest is also read by the
 * standalone SessionStart hook, so the hook must know every requires value and must read answers stored under the variable
 * name.
 */

import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FEATURE_REGISTRY } from '../../feature-panel/registry.js';
import type { FeatureEntry } from '../../feature-panel/types.js';
import { WHATS_NEW_MANIFEST, buildWhatsNewReport, type WhatsNewEntry } from '../index.js';
import type { WhatsNewRequirement } from '../types.js';
import { whatsNewNotice as hookWhatsNewNotice } from '../../../../scripts/lib/whats-new-notice.mjs';

const MANIFEST_FILE = resolve(import.meta.dirname, '../../../../scripts/lib/whats-new-manifest.mjs');

/**
 * Manifest entries (by variable name) that have no panel entry with `whatsNew` yet. The registry is still being filled, so
 * the test accepts exactly this list and fails on any other gap. A later step adds the panel entry and removes its name
 * here; while a name stays listed after its panel entry exists, the test fails, so the list cannot go stale.
 */
const EXPECTED_MANIFEST_WITHOUT_PANEL_ENTRY: readonly string[] = [];

/** The fields the manifest and the panel entry must agree on. `id` is the ledger key and is not compared. */
type Shape = Pick<WhatsNewEntry, 'env' | 'value' | 'summary' | 'since' | 'decision' | 'requires'>;

const COMPARED_FIELDS: readonly (keyof Shape)[] = ['env', 'value', 'summary', 'since', 'decision', 'requires'];

/** The fields in which two entries differ. */
function differingFields(manifest: Shape, panel: Shape): (keyof Shape)[] {
  return COMPARED_FIELDS.filter((field) => manifest[field] !== panel[field]);
}

/** The panel entries that have `whatsNew` and an env switch, in the shape of a manifest entry. */
function panelShapes(features: readonly FeatureEntry[]): Shape[] {
  return features.flatMap((feature) => {
    if (feature.whatsNew === undefined || feature.switch.kind !== 'env') return [];
    return [
      {
        env: feature.switch.env,
        value: feature.switch.on,
        summary: feature.summary,
        since: feature.whatsNew.since,
        decision: feature.whatsNew.decision,
        requires: feature.whatsNew.requires,
      },
    ];
  });
}

/** One requirement value, as the environment that meets it. The record is typed over every requirement, so a new one needs an entry. */
const REQUIREMENT_ENV: Record<WhatsNewRequirement, NodeJS.ProcessEnv> = {
  'telegram-token': { OMC_TELEGRAM_BOT_TOKEN: 'test-token', OMC_TELEGRAM_CHAT_ID: 'test-chat' },
};

const ALL_REQUIREMENTS_MET: NodeJS.ProcessEnv = Object.assign({}, ...Object.values(REQUIREMENT_ENV));

const panel = panelShapes(FEATURE_REGISTRY);
const panelByEnv = new Map(panel.map((shape) => [shape.env, shape] as const));

describe('whats-new manifest and feature panel', () => {
  it('has one manifest entry per variable name', () => {
    const envs = WHATS_NEW_MANIFEST.map((entry) => entry.env);
    expect(new Set(envs).size).toBe(envs.length);
  });

  it('matches each panel entry in env, value, summary, since, decision and requires', () => {
    const differences = WHATS_NEW_MANIFEST.flatMap((entry) => {
      const shape = panelByEnv.get(entry.env);
      if (shape === undefined) return [];
      return differingFields(entry, shape).map((field) => `${entry.env}: ${field} differs`);
    });
    expect(differences).toEqual([]);
  });

  it('lists exactly the manifest entries that the panel does not have yet', () => {
    const missing = WHATS_NEW_MANIFEST.map((entry) => entry.env).filter((env) => !panelByEnv.has(env));
    expect([...missing].sort()).toEqual([...EXPECTED_MANIFEST_WITHOUT_PANEL_ENTRY].sort());
  });

  it('has a manifest entry for every panel entry with whatsNew and an env switch', () => {
    const manifestEnvs = new Set(WHATS_NEW_MANIFEST.map((entry) => entry.env));
    expect(panel.map((shape) => shape.env).filter((env) => !manifestEnvs.has(env))).toEqual([]);
  });

  it('has no imports, so the standalone hook can read it without the TypeScript graph', () => {
    const source = readFileSync(MANIFEST_FILE, 'utf8');
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).not.toMatch(/\bfrom\s+['"]/);
    expect(source).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
  });
});

describe('whats-new manifest comparison on sample data', () => {
  const SAMPLE: Shape = {
    env: 'OMC_SAMPLE_SWITCH',
    value: '1',
    summary: 'Sample switch for the test.',
    since: '5.14.0',
    decision: 'required',
    requires: 'telegram-token',
  };

  /** One change per compared field. */
  const CHANGES: [string, Partial<Shape>][] = [
    ['env', { env: 'OMC_OTHER_SWITCH' }],
    ['value', { value: '0' }],
    ['summary', { summary: 'Another sentence.' }],
    ['since', { since: '5.15.0' }],
    ['decision', { decision: 'optional' }],
    ['requires', { requires: undefined }],
  ];

  it('reports nothing for equal entries', () => {
    expect(differingFields(SAMPLE, { ...SAMPLE })).toEqual([]);
  });

  it.each(CHANGES)('reports %s when only that field differs', (field, change) => {
    expect(differingFields(SAMPLE, { ...SAMPLE, ...change })).toEqual([field]);
  });
});

describe('whats-new standalone hook', () => {
  let home: string;
  let configDir: string;

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-manifest-entries-'));
    configDir = join(home, 'claude');
    mkdirSync(configDir, { recursive: true });
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  /** The hook's session-start notice for a ledger with these answers and this environment. */
  function hookNotice(answered: Record<string, string>, env: NodeJS.ProcessEnv): string {
    mkdirSync(join(home, 'state'), { recursive: true });
    writeFileSync(join(home, 'state', 'features-ledger.json'), JSON.stringify({ seenVersion: '0.0.0', answered }));
    return hookWhatsNewNotice(configDir, { ...env, OMC_HOME: home, OMC_WHATS_NEW_NOTICE: '1' });
  }

  it('counts a required entry with requires only once its requirement is met', () => {
    for (const entry of WHATS_NEW_MANIFEST) {
      if (entry.requires === undefined || entry.decision !== 'required') continue;
      // Every other entry is answered, so the notice is about this entry alone.
      const others = Object.fromEntries(WHATS_NEW_MANIFEST.filter((other) => other.id !== entry.id).map((other) => [other.id, 'off']));
      expect(hookNotice(others, REQUIREMENT_ENV[entry.requires]), `${entry.id} with its requirement`).not.toBe('');
      expect(hookNotice(others, {}), `${entry.id} without its requirement`).toBe('');
    }
  });

  it('reads an answer stored under the variable name', () => {
    const byEnv = Object.fromEntries(WHATS_NEW_MANIFEST.map((entry) => [entry.env, 'off']));
    // Control: with nothing answered and every requirement met, a required entry does wait.
    expect(hookNotice({}, ALL_REQUIREMENTS_MET)).not.toBe('');
    expect(hookNotice(byEnv, ALL_REQUIREMENTS_MET)).toBe('');
  });
});

describe('whats-new report reads an answer stored under the variable name', () => {
  it('offers nothing when every entry is answered under its variable name', () => {
    const report = (answered: Record<string, 'on' | 'off' | 'later'>) =>
      buildWhatsNewReport({
        manifest: WHATS_NEW_MANIFEST,
        ledger: { seenVersion: '0.0.0', answered },
        currentVersion: '5.13.0',
        requirementMet: () => true,
      });
    // Control: with no answers, the required entries are offered.
    expect(report({}).offer.length).toBeGreaterThan(0);
    const answered = Object.fromEntries(WHATS_NEW_MANIFEST.map((entry) => [entry.env, 'off' as const]));
    expect(report(answered).offer).toEqual([]);
  });
});
