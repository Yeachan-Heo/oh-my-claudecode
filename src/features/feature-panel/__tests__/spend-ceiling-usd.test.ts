import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadPanelWith, type PanelDeps } from '../panel.js';
import { REGISTRY } from '../registry.js';
import type { AdapterName, FeatureAdapter, FeatureView } from '../types.js';

const ADAPTER: FeatureAdapter = {
  read: () => ({ state: 'off' }),
  apply: async () => ({ ok: true, message: '' }),
};

const ADAPTERS: Record<AdapterName, FeatureAdapter> = {
  browser: ADAPTER,
  'guard-set': ADAPTER,
  policy: ADAPTER,
  mobile: ADAPTER,
  gui: ADAPTER,
  telemetry: ADAPTER,
  hud: ADAPTER,
  wait: ADAPTER,
};

describe('spend-ceiling state from OMC_SPEND_CEILING_TOKENS and OMC_SPEND_CEILING_USD', () => {
  let root: string;
  let project: string;
  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-spend-ceiling-usd-'));
    const config = join(root, 'claude');
    project = join(root, 'project');
    home = join(root, 'home');
    for (const dir of [config, project, home]) mkdirSync(dir, { recursive: true });
    saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  const spendView = (env: NodeJS.ProcessEnv): FeatureView => {
    const deps: PanelDeps = { registry: REGISTRY, env, cwd: project, home, adapters: ADAPTERS };
    const view = loadPanelWith(deps).features.find((candidate) => candidate.id === 'spend-ceiling');
    if (view === undefined) throw new Error('no view for spend-ceiling');
    return view;
  };

  it('is on with only a USD ceiling', () => {
    expect(spendView({ OMC_SPEND_CEILING_USD: '5' })).toMatchObject({ state: 'on', source: 'shell' });
  });

  it('is on with only a token ceiling', () => {
    expect(spendView({ OMC_SPEND_CEILING_TOKENS: '1000000' })).toMatchObject({ state: 'on', source: 'shell' });
  });

  it('is on with both ceilings set', () => {
    expect(spendView({ OMC_SPEND_CEILING_TOKENS: '1000000', OMC_SPEND_CEILING_USD: '5' })).toMatchObject({ state: 'on' });
  });

  it('is off with neither ceiling set', () => {
    expect(spendView({})).toMatchObject({ state: 'off', source: 'default' });
  });

  it('is on with a USD ceiling when the token variable is blank, as spendPolicy reads it', () => {
    expect(spendView({ OMC_SPEND_CEILING_TOKENS: '  ', OMC_SPEND_CEILING_USD: '5' })).toMatchObject({ state: 'on' });
  });

  it('shows a USD value that is not a positive number as custom, as the admission check refuses it', () => {
    expect(spendView({ OMC_SPEND_CEILING_USD: 'abc' })).toMatchObject({ state: 'custom' });
  });
});
