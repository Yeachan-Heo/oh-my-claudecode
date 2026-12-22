import { describe, expect, it, vi } from 'vitest';
import { render } from '../../hud/render.js';
import { DEFAULT_HUD_CONFIG, PRESET_CONFIGS } from '../../hud/types.js';
import { renderMetrics } from '../../hud/elements/metrics.js';
import type { HudRenderContext, HudConfig } from '../../hud/types.js';

vi.mock('../../lib/version.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/version.js')>()),
  isRuntimePackageLocal: () => false,
}));

const CHARTS = [{
  agent: 'main',
  updated_at: 1,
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
      hostname: false,
      cwd: false,
      gitRepo: false,
      gitBranch: false,
      gitStatus: false,
      apiKeySource: false,
      account: false,
      profile: false,
      metrics,
    },
  };
}

const bars = (line: string) => (line.match(/█/g) ?? []).length;

describe('HUD report_metric element', () => {
  it('shows the chart title when elements.metrics is true', async () => {
    const output = await render(createContext({ metricCharts: CHARTS }), createConfig(true));
    expect(output).toContain('Tokens by model');
  });

  it('shows nothing from the chart when elements.metrics is false', async () => {
    const output = await render(createContext({ metricCharts: CHARTS }), createConfig(false));
    expect(output).not.toContain('Tokens by model');
  });

  it('is off in the default configuration and in every preset', () => {
    expect(DEFAULT_HUD_CONFIG.elements.metrics).toBe(false);
    for (const [preset, elements] of Object.entries(PRESET_CONFIGS)) {
      expect(elements.metrics, preset).toBe(false);
    }
  });
});

const THREE_ROWS = { title: 'Work', rows: [{ label: 'a', value: 10 }, { label: 'b', value: 5 }, { label: 'c', value: 0 }] };
const EIGHT_ROWS = { title: 'Long', rows: Array.from({ length: 8 }, (_, i) => ({ label: `r${i}`, value: i + 1 })) };

describe('HUD report_metric bars and line limit', () => {
  it('full form: bars of a row scale to the largest value (8, 4, 0 for 10, 5, 0)', () => {
    const lines = renderMetrics([THREE_ROWS], undefined, 10, true);
    expect(lines).toHaveLength(4);
    expect(lines.slice(1).map(bars)).toEqual([8, 4, 0]);
  });

  it('a value near Number.MAX_VALUE draws its bar in both forms instead of overflowing and throwing', () => {
    const huge = { title: 'Huge', rows: [{ label: 'x', value: Number.MAX_VALUE }, { label: 'y', value: 1 }] };
    expect(() => renderMetrics([huge], undefined, 10, true)).not.toThrow();
    expect(() => renderMetrics([huge], undefined, 10, false)).not.toThrow();
    expect(renderMetrics([huge], undefined, 10, true).slice(1).map(bars)).toEqual([8, 0]);
    expect(bars(renderMetrics([huge], undefined, 10, false)[0])).toBe(4);
  });

  it('compact form: one line per chart, bars of at most four characters', () => {
    const lines = renderMetrics([THREE_ROWS], undefined, 10, false);
    expect(lines).toHaveLength(1);
    expect(bars(lines[0])).toBe(4 + 2);
  });

  it('full form under maxLines 4 with eight rows: title, two rows and +6 more', () => {
    const lines = renderMetrics([EIGHT_ROWS], undefined, 4, true);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('Long');
    expect(lines[3]).toContain('+6 more');
  });

  it('the line limit is shared: a chart that does not fit is left out', () => {
    const lines = renderMetrics([THREE_ROWS, { title: 'Second', rows: [{ label: 'x', value: 1 }] }, { title: 'Third', rows: [{ label: 'y', value: 1 }] }], undefined, 2, false);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('Second');
  });

  it('with maxOutputLines 4, two charts give exactly two lines', async () => {
    const context = createContext({ metricCharts: [{ agent: 'main', updated_at: 1, charts: [THREE_ROWS, { title: 'Other', rows: [{ label: 'x', value: 1 }] }] }] });
    const config = { ...createConfig(true), elements: { ...createConfig(true).elements, maxOutputLines: 4 } };
    const chartLines = (await render(context, config)).split('\n').filter((line) => line.includes('Work:') || line.includes('Other:'));
    expect(chartLines).toHaveLength(2);
  });

  it('a context warning stays on screen when a long chart is shown, with the line limit at 4', async () => {
    const SIX = { title: 'Long', rows: Array.from({ length: 6 }, (_, i) => ({ label: `r${i}`, value: i + 1 })) };
    const context = createContext({ contextPercent: 95, metricsDetailed: true, metricCharts: [{ agent: 'main', updated_at: 1, charts: [SIX] }] });
    const config = { ...createConfig(true), elements: { ...createConfig(true).elements, maxOutputLines: 4 } };
    const output = await render(context, config);
    expect(output).toContain('ctx 95%');
  });

  it('the full form is used in watch mode and in the full preset, not in the others', async () => {
    const context = createContext({ metricCharts: [{ agent: 'main', updated_at: 1, charts: [THREE_ROWS] }] });
    const chartLines = (out: string) => out.split('\n').filter((line) => line.includes('Work:') || /^ {2}[abc] /.test(line));
    expect(chartLines(await render(context, createConfig(true)))).toHaveLength(1);
    // The full preset allows 12 output lines; the 4-line limit of the other presets would cut the rows (the main line counts too).
    const roomy = { ...createConfig(true), elements: { ...createConfig(true).elements, maxOutputLines: 12 } };
    expect(chartLines(await render({ ...context, metricsDetailed: true }, roomy))).toHaveLength(4);
    expect(chartLines(await render(context, { ...roomy, preset: 'full' }))).toHaveLength(4);
  });
});
