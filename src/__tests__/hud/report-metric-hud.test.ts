import { describe, expect, it, vi } from 'vitest';
import { render } from '../../hud/render.js';
import { DEFAULT_HUD_CONFIG } from '../../hud/types.js';
import type { HudRenderContext, HudConfig } from '../../hud/types.js';

vi.mock('../../lib/version.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/version.js')>()),
  isRuntimePackageLocal: () => false,
}));

const CHARTS = [{
  agent: 'main',
  charts: [{ title: 'Tokens by model', rows: [{ label: 'opus', value: 10 }, { label: 'haiku', value: 5 }] }],
}];

function createContext(overrides: Partial<HudRenderContext> = {}): HudRenderContext {
  return {
    contextPercent: 30,
    modelName: 'claude-sonnet-4.6',
    ralph: null,
    prd: null,
    autopilot: null,
    activeAgents: [],
    todos: [],
    backgroundTasks: [],
    cwd: '/tmp/test',
    lastSkill: null,
    rateLimitsResult: null,
    customBuckets: null,
    pendingPermission: null,
    thinkingState: null,
    sessionHealth: null,
    omcVersion: null,
    updateAvailable: null,
    toolCallCount: 0,
    agentCallCount: 0,
    skillCallCount: 0,
    promptTime: null,
    apiKeySource: null,
    profileName: null,
    sessionSummary: null,
    ...overrides,
  };
}

function createConfig(metrics: boolean): HudConfig {
  return {
    ...DEFAULT_HUD_CONFIG,
    elements: {
      ...DEFAULT_HUD_CONFIG.elements,
      omcLabel: false,
      rateLimits: false,
      ralph: false,
      autopilot: false,
      prdStory: false,
      activeSkills: false,
      lastSkill: false,
      contextBar: false,
      agents: false,
      backgroundTasks: false,
      todos: false,
      permissionStatus: false,
      thinking: false,
      sessionHealth: false,
      metrics,
    },
  };
}

describe('HUD report_metric element', () => {
  it('shows the chart title when elements.metrics is true', async () => {
    const output = await render(createContext({ metricCharts: CHARTS }), createConfig(true));
    expect(output).toContain('Tokens by model');
  });

  it('shows nothing from the chart when elements.metrics is false', async () => {
    const output = await render(createContext({ metricCharts: CHARTS }), createConfig(false));
    expect(output).not.toContain('Tokens by model');
  });

  it('is off in the default configuration', () => {
    expect(DEFAULT_HUD_CONFIG.elements.metrics).toBe(false);
  });
});
