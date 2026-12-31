import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectAttention } from '../../features/attention/index.js';
import { resolveSessionStatePaths } from '../../lib/worktree-paths.js';
import { alignHudOutput, limitOutputLines } from '../../hud/render.js';
import { render } from '../../hud/render.js';
import { DEFAULT_ELEMENT_ORDER, DEFAULT_HUD_CONFIG, PRESET_CONFIGS, type HudRenderContext, type HudConfig } from '../../hud/types.js';
import { renderJev } from '../../hud/elements/jev.js';
import type { JevLiveState } from '../../hooks/jev/live-state.js';
import { stringWidth, stripAnsi } from '../../utils/string-width.js';
import { red, yellow } from '../../hud/colors.js';
import type { CostForecastView } from '../../hud/cost-forecast.js';

// Force non-local so the OMC banner omits the "L" local-build suffix under test.
vi.mock('../../lib/version.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/version.js')>()),
  isRuntimePackageLocal: () => false,
}));

// Mock git elements
vi.mock('../../hud/elements/git.js', () => ({
  renderGitRepo: vi.fn(() => 'repo:my-repo'),
  renderGitBranch: vi.fn(() => 'branch:main'),
}));

vi.mock('../../hud/elements/cwd.js', () => ({
  renderCwd: vi.fn(() => '~/workspace/project'),
}));

describe('limitOutputLines', () => {
  describe('basic functionality', () => {
    it('returns all lines when count is within limit', () => {
      const lines = ['line1', 'line2', 'line3'];
      const result = limitOutputLines(lines, 5);
      expect(result).toEqual(['line1', 'line2', 'line3']);
      expect(result).toHaveLength(3);
    });

    it('returns all lines when count equals limit', () => {
      const lines = ['line1', 'line2', 'line3', 'line4'];
      const result = limitOutputLines(lines, 4);
      expect(result).toEqual(['line1', 'line2', 'line3', 'line4']);
      expect(result).toHaveLength(4);
    });

    it('truncates lines with indicator when count exceeds limit', () => {
      const lines = ['header', 'detail1', 'detail2', 'detail3', 'detail4', 'detail5'];
      const result = limitOutputLines(lines, 4);
      expect(result).toEqual(['header', 'detail1', 'detail2', '... (+3 lines)']);
      expect(result).toHaveLength(4);
    });

    it('preserves the first (header) line when truncating', () => {
      const lines = ['[OMC] Header Line', 'Agents: ...', 'Todos: ...', 'Analytics: ...', 'Extra: ...'];
      const result = limitOutputLines(lines, 3);
      expect(result[0]).toBe('[OMC] Header Line');
      expect(result).toHaveLength(3);
      expect(result[2]).toBe('... (+3 lines)');
    });

    it('handles empty array', () => {
      const result = limitOutputLines([], 4);
      expect(result).toEqual([]);
      expect(result).toHaveLength(0);
    });

    it('handles single line array', () => {
      const result = limitOutputLines(['only line'], 4);
      expect(result).toEqual(['only line']);
      expect(result).toHaveLength(1);
    });
  });

  describe('truncation indicator', () => {
    it('shows correct count of truncated lines', () => {
      const lines = ['line1', 'line2', 'line3', 'line4', 'line5', 'line6'];
      const result = limitOutputLines(lines, 3);
      expect(result).toEqual(['line1', 'line2', '... (+4 lines)']);
    });

    it('shows +2 lines when truncating 5 lines to 4', () => {
      const lines = ['a', 'b', 'c', 'd', 'e'];
      const result = limitOutputLines(lines, 4);
      expect(result[3]).toBe('... (+2 lines)');
    });
  });

  describe('default value usage', () => {
    it('uses DEFAULT_HUD_CONFIG.elements.maxOutputLines when maxLines not specified', () => {
      const defaultLimit = DEFAULT_HUD_CONFIG.elements.maxOutputLines;
      const lines = Array.from({ length: 10 }, (_, i) => `line${i + 1}`);
      const result = limitOutputLines(lines);
      expect(result).toHaveLength(defaultLimit);
    });

    it('uses DEFAULT_HUD_CONFIG.elements.maxOutputLines when maxLines is undefined', () => {
      const defaultLimit = DEFAULT_HUD_CONFIG.elements.maxOutputLines;
      const lines = Array.from({ length: 10 }, (_, i) => `line${i + 1}`);
      const result = limitOutputLines(lines, undefined);
      expect(result).toHaveLength(defaultLimit);
    });

    it('overrides default when maxLines is explicitly provided', () => {
      const lines = Array.from({ length: 10 }, (_, i) => `line${i + 1}`);
      const result = limitOutputLines(lines, 2);
      expect(result).toHaveLength(2);
      expect(result).toEqual(['line1', '... (+9 lines)']);
    });
  });

  describe('edge cases', () => {
    it('handles maxLines of 1', () => {
      const lines = ['header', 'detail1', 'detail2'];
      const result = limitOutputLines(lines, 1);
      expect(result).toEqual(['... (+3 lines)']);
      expect(result).toHaveLength(1);
    });

    it('clamps maxLines of 0 to 1', () => {
      const lines = ['header', 'detail1'];
      const result = limitOutputLines(lines, 0);
      expect(result).toEqual(['... (+2 lines)']);
      expect(result).toHaveLength(1);
    });

    it('clamps negative maxLines to 1', () => {
      const lines = ['header', 'detail1', 'detail2'];
      const result = limitOutputLines(lines, -5);
      expect(result).toHaveLength(1);
    });

    it('does not mutate the original array', () => {
      const original = ['line1', 'line2', 'line3', 'line4', 'line5'];
      const originalCopy = [...original];
      limitOutputLines(original, 2);
      expect(original).toEqual(originalCopy);
    });

    it('handles lines with multiline content (newlines within strings)', () => {
      const lines = ['header\nwith newline', 'detail1', 'detail2'];
      const result = limitOutputLines(lines, 2);
      expect(result).toEqual(['header\nwith newline', '... (+2 lines)']);
    });

    it('handles lines with empty strings', () => {
      const lines = ['header', '', 'detail', ''];
      const result = limitOutputLines(lines, 3);
      expect(result).toEqual(['header', '', '... (+2 lines)']);
    });
  });

  describe('preset-specific defaults', () => {
    it('has correct maxOutputLines for each preset', () => {
      expect(PRESET_CONFIGS.minimal.maxOutputLines).toBe(2);
      expect(PRESET_CONFIGS.focused.maxOutputLines).toBe(4);
      expect(PRESET_CONFIGS.full.maxOutputLines).toBe(12);
      expect(PRESET_CONFIGS.dense.maxOutputLines).toBe(6);
      expect(PRESET_CONFIGS.opencode.maxOutputLines).toBe(4);
    });
  });

  describe('Issue #222 scenario simulation', () => {
    it('prevents input field shrinkage by limiting excessive HUD output', () => {
      const excessiveOutput = [
        '[OMC] Rate: 45% | Context: 30%',
        'agents: architect(5m) | executor(2m) | explorer',
        'todos: [1/5] Implementing feature X',
        'Analytics: $1.23 | 50k tokens | Cache: 67%',
        'Budget warning: Approaching limit',
        'Agent detail 1: Working on...',
        'Agent detail 2: Searching...',
        'Extra line that would cause shrinkage',
      ];

      const result = limitOutputLines(excessiveOutput, 4);

      expect(result).toHaveLength(4);
      expect(result[0]).toContain('[OMC]');
      expect(result[3]).toBe('... (+5 lines)');
    });

    it('works with DEFAULT_HUD_CONFIG elements.maxOutputLines value of 4', () => {
      expect(DEFAULT_HUD_CONFIG.elements.maxOutputLines).toBe(4);
    });
  });
});

describe('gitInfoPosition configuration', () => {
  const createMockContext = (): HudRenderContext => ({
    contextPercent: 30,
    modelName: 'claude-sonnet-4-5',
    ralph: null,
    prd: null,
    autopilot: null,
    activeAgents: [],
    todos: [],
    backgroundTasks: [],
    cwd: '/home/user/project',
    lastSkill: null,
    rateLimitsResult: null,
    customBuckets: null,
    pendingPermission: null,
    thinkingState: null,
    sessionHealth: { durationMinutes: 10, messageCount: 5, health: 'healthy' },
    omcVersion: '4.5.4',
    updateAvailable: null,
    toolCallCount: 0,
    agentCallCount: 0,
    skillCallCount: 0,
    promptTime: null,
    apiKeySource: null,
    profileName: null,
    sessionSummary: null,
  });

  const createMockConfig = (gitInfoPosition: 'above' | 'below'): HudConfig => ({
    preset: 'focused',
    elements: {
      ...DEFAULT_HUD_CONFIG.elements,
      cwd: true,
      gitRepo: true,
      gitBranch: true,
      gitInfoPosition,
      omcLabel: true,
      rateLimits: false,
      ralph: false,
      autopilot: false,
      prdStory: false,
      activeSkills: false,
      contextBar: false,
      agents: false,
      backgroundTasks: false,
      todos: false,
      promptTime: false,
      sessionHealth: false,
    },
    thresholds: DEFAULT_HUD_CONFIG.thresholds,
    staleTaskThresholdMinutes: 30,
    contextLimitWarning: DEFAULT_HUD_CONFIG.contextLimitWarning,
    usageApiPollIntervalMs: DEFAULT_HUD_CONFIG.usageApiPollIntervalMs,
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('default value', () => {
    it('defaults to "above" for backward compatibility', () => {
      expect(DEFAULT_HUD_CONFIG.elements.gitInfoPosition).toBe('above');
    });
  });

  describe('preset configurations', () => {
    it('all presets have gitInfoPosition set to "above"', () => {
      expect(PRESET_CONFIGS.minimal.gitInfoPosition).toBe('above');
      expect(PRESET_CONFIGS.focused.gitInfoPosition).toBe('above');
      expect(PRESET_CONFIGS.full.gitInfoPosition).toBe('above');
      expect(PRESET_CONFIGS.dense.gitInfoPosition).toBe('above');
      expect(PRESET_CONFIGS.opencode.gitInfoPosition).toBe('above');
    });
  });

  describe('render with gitInfoPosition: above', () => {
    it('places git info line before the main HUD header', async () => {
      const context = createMockContext();
      const config = createMockConfig('above');

      const result = await render(context, config);
      const lines = result.split('\n');

      // First line should be git info
      expect(lines[0]).toContain('repo:my-repo');
      expect(lines[0]).toContain('branch:main');
      // Second line should be the main HUD header (with ANSI codes from bold())
      expect(lines[1]).toMatch(/\[OMC/);
    });

    it('maintains traditional layout with git info above', async () => {
      const context = createMockContext();
      const config = createMockConfig('above');

      const result = await render(context, config);
      const lines = result.split('\n');

      expect(lines.length).toBeGreaterThanOrEqual(2);
      // Git info comes first
      expect(lines[0]).toContain('~/workspace/project');
      // Main header comes second (with ANSI codes from bold())
      expect(lines[1]).toMatch(/\[OMC/);
    });
  });

  describe('render with gitInfoPosition: below', () => {
    it('places git info line after the main HUD header', async () => {
      const context = createMockContext();
      const config = createMockConfig('below');

      const result = await render(context, config);
      const lines = result.split('\n');

      // First line should be the main HUD header (with ANSI codes from bold())
      expect(lines[0]).toMatch(/\[OMC/);
      // Second line should be git info
      expect(lines[1]).toContain('repo:my-repo');
      expect(lines[1]).toContain('branch:main');
    });

    it('places main header before git info', async () => {
      const context = createMockContext();
      const config = createMockConfig('below');

      const result = await render(context, config);
      const lines = result.split('\n');

      expect(lines.length).toBeGreaterThanOrEqual(2);
      // Main header comes first (with ANSI codes from bold())
      expect(lines[0]).toMatch(/\[OMC/);
      // Git info comes second
      expect(lines[1]).toContain('~/workspace/project');
    });
  });

  describe('fallback behavior', () => {
    it('defaults to "above" when gitInfoPosition is undefined', async () => {
      const context = createMockContext();
      const config = createMockConfig('above');
      // Simulate undefined by omitting from elements
      const { gitInfoPosition: _, ...elementsWithoutPosition } = config.elements;
      const configWithoutPosition = {
        ...config,
        elements: elementsWithoutPosition as typeof config.elements,
      };

      const result = await render(context, configWithoutPosition);
      const lines = result.split('\n');

      // Should default to above behavior
      // Git info should be in the first line (if present)
      const firstLineIsGitInfo = lines[0]?.includes('repo:') || lines[0]?.includes('branch:');
      const firstLineIsHeader = lines[0]?.includes('[OMC]');

      // Either git info is first, or if no git info, header is first
      expect(firstLineIsGitInfo || firstLineIsHeader).toBe(true);
    });
  });

  describe('rate limit rendering', () => {
    it('prefers stale usage percentages over [API 429] when cached data exists', async () => {
      const context = createMockContext();
      context.rateLimitsResult = {
        rateLimits: {
          fiveHourPercent: 45,
          weeklyPercent: 12,
          fiveHourResetsAt: null,
          weeklyResetsAt: null,
        },
        error: 'rate_limited',
      };
      const config = createMockConfig('above');
      config.elements.rateLimits = true;

      const result = await render(context, config);

      expect(result).toContain('45%');
      expect(result).toContain('12%');
      expect(result).not.toContain('[API 429]');
    });
  });
});

describe('maxWidth wrapMode behavior', () => {
  const createMockContext = (): HudRenderContext => ({
    contextPercent: 30,
    modelName: '',
    ralph: null,
    prd: null,
    autopilot: null,
    activeAgents: [],
    todos: [],
    backgroundTasks: [],
    cwd: '/home/user/project',
    lastSkill: null,
    rateLimitsResult: null,
    customBuckets: null,
    pendingPermission: null,
    thinkingState: null,
    sessionHealth: null,
    omcVersion: '4.5.4',
    updateAvailable: null,
    toolCallCount: 0,
    agentCallCount: 0,
    skillCallCount: 0,
    promptTime: null,
    apiKeySource: null,
    profileName: null,
    sessionSummary: null,
  });

  const createWrapConfig = (
    wrapMode: 'truncate' | 'wrap',
    maxWidth: number,
    maxOutputLines = 6
  ): HudConfig => ({
    preset: 'focused',
    elements: {
      ...DEFAULT_HUD_CONFIG.elements,
      omcLabel: true,
      rateLimits: false,
      ralph: false,
      autopilot: false,
      prdStory: false,
      activeSkills: false,
      contextBar: true,
      agents: false,
      backgroundTasks: false,
      todos: false,
      promptTime: false,
      sessionHealth: false,
      maxOutputLines,
    },
    thresholds: DEFAULT_HUD_CONFIG.thresholds,
    staleTaskThresholdMinutes: 30,
    contextLimitWarning: {
      ...DEFAULT_HUD_CONFIG.contextLimitWarning,
      threshold: 101,
    },
    usageApiPollIntervalMs: DEFAULT_HUD_CONFIG.usageApiPollIntervalMs,
    maxWidth,
    wrapMode,
  });

  it('uses truncate mode by default when wrapMode is not provided', async () => {
    const context = createMockContext();
    context.contextPercent = 88; // makes header longer
    const config = createWrapConfig('truncate', 24);
    delete (config as Partial<HudConfig>).wrapMode;

    const result = await render(context, config);
    const lines = result.split('\n');
    expect(lines[0]).toMatch(/\.\.\.$/);
  });

  it('wraps long HUD lines at separator boundaries in wrap mode', async () => {
    const context = createMockContext();
    context.contextPercent = 88;
    const config = createWrapConfig('wrap', 24);

    const result = await render(context, config);
    const lines = result.split('\n');

    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toContain('[OMC');
    lines.forEach(line => {
      expect(stringWidth(line)).toBeLessThanOrEqual(24);
    });
  });

  it('respects maxOutputLines after wrap expansion', async () => {
    const context = createMockContext();
    context.contextPercent = 88;
    const config = createWrapConfig('wrap', 14, 2);

    const result = await render(context, config);
    const lines = result.split('\n');

    expect(lines).toHaveLength(2);
    lines.forEach(line => {
      expect(stringWidth(line)).toBeLessThanOrEqual(14);
    });
  });

  it('keeps truncation indicator within maxWidth when maxOutputLines is hit', async () => {
    const context = createMockContext();
    context.contextPercent = 88;
    const config = createWrapConfig('wrap', 8, 1);

    const result = await render(context, config);
    const lines = result.split('\n');

    expect(lines).toHaveLength(1);
    expect(stringWidth(lines[0] ?? '')).toBeLessThanOrEqual(8);
  });
});

describe('token usage rendering', () => {
  const createTokenContext = (): HudRenderContext => ({
    contextPercent: 30,
    modelName: 'claude-sonnet-4-5',
    ralph: null,
    prd: null,
    autopilot: null,
    activeAgents: [],
    todos: [],
    backgroundTasks: [],
    cwd: '/home/user/project',
    lastSkill: null,
    rateLimitsResult: null,
    customBuckets: null,
    pendingPermission: null,
    thinkingState: null,
    sessionHealth: { durationMinutes: 10, messageCount: 5, health: 'healthy' },
    lastRequestTokenUsage: { inputTokens: 1250, outputTokens: 340, reasoningTokens: 120 },
    sessionTotalTokens: 6590,
    omcVersion: '4.5.4',
    updateAvailable: null,
    toolCallCount: 0,
    agentCallCount: 0,
    skillCallCount: 0,
    promptTime: null,
    apiKeySource: null,
    profileName: null,
    sessionSummary: null,
  });

  const createTokenConfig = (showTokens?: boolean): HudConfig => ({
    preset: 'focused',
    elements: {
      ...DEFAULT_HUD_CONFIG.elements,
      omcLabel: true,
      rateLimits: false,
      ralph: false,
      autopilot: false,
      prdStory: false,
      activeSkills: false,
      contextBar: false,
      agents: false,
      backgroundTasks: false,
      todos: false,
      promptTime: false,
      sessionHealth: true,
      showTokens,
      maxOutputLines: 4,
    },
    thresholds: DEFAULT_HUD_CONFIG.thresholds,
    staleTaskThresholdMinutes: 30,
    contextLimitWarning: {
      ...DEFAULT_HUD_CONFIG.contextLimitWarning,
      threshold: 101,
    },
    usageApiPollIntervalMs: DEFAULT_HUD_CONFIG.usageApiPollIntervalMs,
  });

  it('shows last-request token usage when enabled', async () => {
    const result = await render(createTokenContext(), createTokenConfig(true));

    expect(result).toContain('tok:i1.3k/o340 r120 s6.6k');
  });

  it('omits last-request token usage when explicitly disabled', async () => {
    const result = await render(createTokenContext(), createTokenConfig(false));

    expect(result).not.toContain('tok:');
  });

  it('renders the short session ID in the session slot when sessionDisplay is id (#5293)', async () => {
    const config = createTokenConfig(false);
    const idConfig = { ...config, elements: { ...config.elements, sessionDisplay: 'id' as const } };
    const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, '');

    const shown = plain(await render({ ...createTokenContext(), sessionId: 'abcd1234-5678-90ef' }, idConfig));
    expect(shown).toContain('session:abcd1234');
    expect(shown).not.toContain('session:10m');

    const missing = plain(await render({ ...createTokenContext(), sessionId: null }, idConfig));
    expect(missing).not.toContain('session:');

    expect(plain(await render({ ...createTokenContext(), sessionId: 'abcd1234' }, config))).toContain('session:10m');
  });
});


describe('layout element ordering', () => {
  const createMockContext = (): HudRenderContext => ({
    contextPercent: 50,
    modelName: 'claude-sonnet-4-5',
    ralph: null,
    prd: null,
    autopilot: null,
    activeAgents: [],
    todos: [],
    backgroundTasks: [],
    cwd: '/home/user/project',
    lastSkill: null,
    rateLimitsResult: null,
    customBuckets: null,
    pendingPermission: null,
    thinkingState: null,
    sessionHealth: { durationMinutes: 10, messageCount: 5, health: 'healthy' },
    omcVersion: '4.5.4',
    updateAvailable: null,
    toolCallCount: 5,
    agentCallCount: 1,
    skillCallCount: 0,
    promptTime: null,
    apiKeySource: null,
    profileName: null,
    sessionSummary: null,
  });

  const createLayoutConfig = (layout?: HudConfig['layout']): HudConfig => ({
    preset: 'focused',
    elements: {
      ...DEFAULT_HUD_CONFIG.elements,
      omcLabel: true,
      contextBar: true,
      gitBranch: true,
      rateLimits: false,
      ralph: false,
      autopilot: false,
      prdStory: false,
      activeSkills: false,
      agents: false,
      backgroundTasks: false,
      todos: false,
      promptTime: false,
      sessionHealth: true,
      showCallCounts: true,
      maxOutputLines: 6,
    },
    thresholds: DEFAULT_HUD_CONFIG.thresholds,
    staleTaskThresholdMinutes: 30,
    contextLimitWarning: { ...DEFAULT_HUD_CONFIG.contextLimitWarning, threshold: 101 },
    usageApiPollIntervalMs: DEFAULT_HUD_CONFIG.usageApiPollIntervalMs,
    layout,
  });

  const createElementOrderConfig = (elementOrder?: string[]): HudConfig => ({
    ...createLayoutConfig(),
    elementOrder,
  });

  it('renders the account pool line only when the context carries an account view', async () => {
    const plain = stripAnsi(await render(createMockContext(), createLayoutConfig()));
    expect(plain).not.toContain('pool:');

    const inSession = stripAnsi(await render({
      ...createMockContext(),
      accountPool: { accountId: 'b', mode: 'soft', benched: null, lastChange: null, notice: null, gatewayDown: true },
    }, createLayoutConfig()));
    expect(inSession).toContain('pool: b · pinned (soft) · account gateway down');
  });

  it('safeMode false: the resume command keeps its plain spaces and the other lines get non-breaking ones', async () => {
    const command = "OMC_PROVIDER_PROFILE='acme' '/usr/bin/node' '/opt/omc/scripts/provider/provider-accounts-launch.cjs' --resume-on b --session s2";
    const context: HudRenderContext = {
      ...createMockContext(),
      accountPool: { accountId: 'a', mode: 'auto', benched: null, lastChange: null, gatewayDown: false, notice: { session: 's2', account: 'a', next: 'b', command, file: '/state/accounts/notices/s2.json' } },
    };
    const output = await render(context, createLayoutConfig());
    expect(output.endsWith(`\n${command}`)).toBe(true);
    const aligned = alignHudOutput(output, command);
    expect(aligned.endsWith(`\n${command}`)).toBe(true);
    expect(aligned.slice(0, -command.length)).toContain('pool:\u00A0a');
    expect(alignHudOutput(`x y\n${command}`, command)).toBe(`x\u00A0y\n${command}`);
    expect(alignHudOutput('x y', null)).toBe('x\u00A0y');
  });

  it('prints a resume command longer than maxWidth whole, as the last line of render()', async () => {
    const command = "OMC_PROVIDER_PROFILE='acme' '/home/user/.local/share/omc/scripts/provider/provider-accounts-launch.cjs' --resume-on spare-account-2 --session 0123abcd-4567-89ef-0123-456789abcdef";
    expect(command.length).toBeGreaterThan(100);
    const context: HudRenderContext = {
      ...createMockContext(),
      accountPool: { accountId: 'a', mode: 'auto', benched: null, lastChange: null, gatewayDown: false, notice: { session: 's2', account: 'a', next: 'b', command, file: '/state/accounts/notices/s2.json' } },
    };
    const output = await render(context, { ...createLayoutConfig(), maxWidth: 100 });
    expect(output.split('\n').at(-1)).toBe(command);
  });

  it('leaves the login account label out of an account session, also when the pool line is off', async () => {
    // The login label names the host login; in an account session it is not the pool account, so it is never shown there.
    const configDir = mkdtempSync(join(tmpdir(), 'omc-render-login-'));
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'login@example.com' } }));
    const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const savedApiKey = process.env.ANTHROPIC_API_KEY;
    process.env.CLAUDE_CONFIG_DIR = configDir;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const base = createLayoutConfig();
      const withLogin: HudConfig = { ...base, elements: { ...base.elements, account: true, accountPool: false } };
      const outside = stripAnsi(await render(createMockContext(), withLogin));
      expect(outside).toContain('login@example.com');
      const inSession = stripAnsi(await render({ ...createMockContext(), accountSession: true, accountPool: null }, withLogin));
      expect(inSession).not.toContain('login@example.com');
    } finally {
      if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
      if (savedApiKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedApiKey;
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('uses DEFAULT_ELEMENT_ORDER when no layout is configured', async () => {
    const context = createMockContext();
    const config = createLayoutConfig(); // no layout

    const result = await render(context, config);
    const lines = result.split('\n');

    // line1 has gitBranch, main has [OMC]
    expect(lines[0]).toContain('branch:');
    expect(lines[1]).toContain('[OMC');
  });

  it('reorders main elements according to layout.main', async () => {
    const context = createMockContext();
    // Put contextBar before omcLabel
    const config = createLayoutConfig({
      main: ['contextBar', 'omcLabel', 'session', 'callCounts'],
    });

    const result = await render(context, config);
    const lines = result.split('\n');

    // Find the main line (has [OMC])
    const mainLine = lines.find(l => l.includes('[OMC'));
    expect(mainLine).toBeDefined();

    // contextBar should appear before [OMC]
    const ctxIdx = mainLine!.indexOf('ctx:');
    const omcIdx = mainLine!.indexOf('[OMC');
    expect(ctxIdx).toBeLessThan(omcIdx);
  });

  it('moves elements between groups via layout', async () => {
    const context = createMockContext();
    // Move omcLabel to line1, gitBranch stays in line1 too
    const config = createLayoutConfig({
      line1: ['omcLabel', 'gitBranch'],
      main: ['contextBar', 'session', 'callCounts'],
    });

    const result = await render(context, config);
    const lines = result.split('\n');

    // line1 should have both [OMC] and branch:
    expect(lines[0]).toContain('[OMC');
    expect(lines[0]).toContain('branch:');

    // main should have contextBar but not [OMC]
    expect(lines[1]).toContain('ctx:');
    expect(lines[1]).not.toContain('[OMC');
  });

  it('skips elements not in layout silently', async () => {
    const context = createMockContext();
    // Only include omcLabel in main, skip everything else
    const config = createLayoutConfig({
      line1: [],
      main: ['omcLabel'],
      detail: [],
    });

    const result = await render(context, config);

    // Should only have the OMC label, no other elements
    expect(result).toContain('[OMC');
    expect(result).not.toContain('ctx:');
    expect(result).not.toContain('branch:');
  });

  it('ignores unknown element names in layout', async () => {
    const context = createMockContext();
    const config = createLayoutConfig({
      main: ['nonExistentElement', 'omcLabel'],
    });

    const result = await render(context, config);

    // Should still render omcLabel without error
    expect(result).toContain('[OMC');
  });

  it('produces no line1 output when line1 layout is empty', async () => {
    const context = createMockContext();
    const config = createLayoutConfig({
      line1: [],
      main: ['omcLabel'],
    });

    const result = await render(context, config);
    const lines = result.split('\n');

    // First line should be main (OMC), no git info line
    expect(lines[0]).toContain('[OMC');
    expect(lines).toHaveLength(1);
  });

  it('falls back to DEFAULT_ELEMENT_ORDER for omitted groups', async () => {
    const context = createMockContext();
    // Only specify main order; line1 and detail use defaults
    const config = createLayoutConfig({
      main: ['contextBar', 'omcLabel'],
    });

    const result = await render(context, config);
    const lines = result.split('\n');

    // line1 should use default order (gitBranch)
    expect(lines[0]).toContain('branch:');

    // main should use custom order (ctx before OMC)
    const mainLine = lines.find(l => l.includes('[OMC'));
    expect(mainLine).toBeDefined();
    const ctxIdx = mainLine!.indexOf('ctx:');
    const omcIdx = mainLine!.indexOf('[OMC');
    expect(ctxIdx).toBeLessThan(omcIdx);
  });

  it('reorders main elements according to elementOrder and appends unspecified defaults', async () => {
    const context = createMockContext();
    const config = createElementOrderConfig(['contextBar', 'omcLabel']);

    const result = await render(context, config);
    const lines = result.split('\n');
    const mainLine = lines.find(l => l.includes('[OMC'));

    expect(mainLine).toBeDefined();
    expect(mainLine!).toContain('ctx:');
    expect(mainLine!).toContain('session:');
    expect(mainLine!).toMatch(/(?:🔧5|T:5)/);
    expect(mainLine!.indexOf('ctx:')).toBeLessThan(mainLine!.indexOf('[OMC'));
    expect(mainLine!.indexOf('[OMC')).toBeLessThan(mainLine!.indexOf('session:'));
  });

  it('ignores unknown names in elementOrder silently', async () => {
    const context = createMockContext();
    const config = createElementOrderConfig(['unknownElement', 'contextBar', 'omcLabel']);

    const result = await render(context, config);
    const lines = result.split('\n');
    const mainLine = lines.find(l => l.includes('[OMC'));

    expect(mainLine).toBeDefined();
    expect(mainLine!.indexOf('ctx:')).toBeLessThan(mainLine!.indexOf('[OMC'));
  });

  it('lets layout.main override elementOrder when both are present', async () => {
    const context = createMockContext();
    const config: HudConfig = {
      ...createElementOrderConfig(['contextBar', 'omcLabel']),
      layout: {
        main: ['omcLabel', 'contextBar'],
      },
    };

    const result = await render(context, config);
    const lines = result.split('\n');
    const mainLine = lines.find(l => l.includes('[OMC'));

    expect(mainLine).toBeDefined();
    expect(mainLine!.indexOf('[OMC')).toBeLessThan(mainLine!.indexOf('ctx:'));
  });
});

describe('optional HUD line defaults', () => {
  it('does not emit a blank header line when all top-line elements are disabled', async () => {
    const context: HudRenderContext = {
      contextPercent: 30,
      modelName: 'claude-sonnet-4-5',
      ralph: null,
      prd: null,
      autopilot: null,
      activeAgents: [],
      todos: [],
      backgroundTasks: [],
      cwd: '/home/user/project',
      lastSkill: null,
      rateLimitsResult: null,
      customBuckets: null,
      pendingPermission: null,
      thinkingState: null,
      sessionHealth: { durationMinutes: 10, messageCount: 5, health: 'healthy' },
      omcVersion: '4.5.4',
      updateAvailable: null,
      toolCallCount: 0,
      agentCallCount: 0,
      skillCallCount: 0,
      promptTime: null,
      apiKeySource: null,
      profileName: null,
      sessionSummary: null,
    };

    const config: HudConfig = {
      ...DEFAULT_HUD_CONFIG,
      elements: {
        ...DEFAULT_HUD_CONFIG.elements,
        omcLabel: false,
        rateLimits: false,
        permissionStatus: false,
        thinking: false,
        promptTime: false,
        sessionHealth: false,
        ralph: false,
        autopilot: false,
        prdStory: false,
        activeSkills: false,
        lastSkill: false,
        contextBar: false,
        agents: false,
        backgroundTasks: false,
        todos: false,
        showCallCounts: false,
        cwd: true,
        gitRepo: false,
        gitBranch: false,
        model: false,
      },
    };

    await expect(render(context, config)).resolves.toBe('~/workspace/project');
  });
});

describe('HUD model display', () => {
  const createModelContext = (modelName: string | null, modelId: string | null = null): HudRenderContext => ({
    contextPercent: 0,
    modelName,
    modelId,
    ralph: null,
    prd: null,
    autopilot: null,
    activeAgents: [],
    todos: [],
    backgroundTasks: [],
    cwd: '/home/user/project',
    lastSkill: null,
    rateLimitsResult: null,
    customBuckets: null,
    pendingPermission: null,
    thinkingState: null,
    sessionHealth: null,
    omcVersion: '4.14.0',
    updateAvailable: null,
    toolCallCount: 0,
    agentCallCount: 0,
    skillCallCount: 0,
    promptTime: null,
    apiKeySource: null,
    profileName: null,
    sessionSummary: null,
  });

  const modelConfig: HudConfig = {
    ...DEFAULT_HUD_CONFIG,
    elements: {
      ...DEFAULT_HUD_CONFIG.elements,
      model: true,
      omcLabel: true,
      rateLimits: false,
      permissionStatus: false,
      thinking: false,
      promptTime: false,
      sessionHealth: false,
      ralph: false,
      autopilot: false,
      prdStory: false,
      activeSkills: false,
      lastSkill: false,
      contextBar: false,
      agents: false,
      backgroundTasks: false,
      todos: false,
      showCallCounts: false,
      gitBranch: false,
      gitStatus: false,
      profile: false,
    },
    layout: {
      line1: [],
      main: ['omcLabel', 'model'],
      detail: [],
    },
  };

  it('renders the Claude model when statusline stdin provides reliable metadata', async () => {
    const output = await render(createModelContext('Claude Sonnet 4.5'), modelConfig);

    expect(output.split('\n')).toHaveLength(1);
    expect(output).toContain('[OMC#4.14.0]');
    expect(output).toContain('model:[Sonnet 4.5]');
  });

  it('renders full format from raw model id when display name is also available', async () => {
    const output = await render(createModelContext(
      'Claude Sonnet 4.5',
      'claude-sonnet-4-5-20250929',
    ), {
      ...modelConfig,
      elements: {
        ...modelConfig.elements,
        modelFormat: 'full',
      },
    });

    expect(output).toContain('model:[claude-sonnet-4-5-20250929]');
    expect(output).not.toContain('Claude Sonnet 4.5');
  });

  it('renders configured model label through HUD labels', async () => {
    const output = await render(createModelContext('Claude Sonnet 4.5'), {
      ...modelConfig,
      labels: {
        ...DEFAULT_HUD_CONFIG.labels!,
        model: '模型',
      },
    });

    expect(output).toContain('模型:[Sonnet 4.5]');
    expect(output).not.toContain('model:[Sonnet 4.5]');
  });

  it('renders the model without square brackets when modelBrackets is false', async () => {
    const output = await render(createModelContext('Claude Sonnet 4.5'), {
      ...modelConfig,
      elements: {
        ...modelConfig.elements,
        modelBrackets: false,
      },
    });

    expect(output).toContain('model: Sonnet 4.5');
    expect(output).not.toContain('model:[Sonnet 4.5]');
  });

  it('omits the model segment when model metadata is unavailable', async () => {
    const output = await render(createModelContext(null), modelConfig);

    expect(output).toBe('\u001b[1m[OMC#4.14.0]\u001b[0m');
    expect(output).not.toContain('Unknown');
  });
});

describe('HUD attention queue', () => {
  const NOW = '2026-12-18T10:00:00.000Z';

  it('shows the queue while two sessions run missions and a third has a blocked one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hud-attention-'));
    try {
      const repo = join(root, 'repo');
      const bin = join(root, 'bin');
      mkdirSync(repo);
      mkdirSync(bin);
      execFileSync('git', ['init', '-q', repo]);

      const rows = join(root, 'rows.json');
      writeFileSync(
        rows,
        JSON.stringify([
          { sessionId: 'A', kind: 'interactive', status: 'busy', cwd: repo },
          { sessionId: 'B', kind: 'interactive', status: 'busy', cwd: repo },
          { sessionId: 'C', kind: 'interactive', status: 'busy', cwd: repo },
        ]),
      );
      writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat "${rows}"\n`, { mode: 0o755 });

      const writeMission = (sessionId: string, status: 'running' | 'blocked'): void => {
        const path = resolveSessionStatePaths('mission-state', sessionId, repo).sessionScoped;
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(
          path,
          JSON.stringify({
            updatedAt: NOW,
            missions: [
              {
                id: `session:${sessionId}:ultrawork:0`,
                source: 'session',
                name: `${sessionId} ${status}`,
                objective: 'Build the thing',
                createdAt: NOW,
                updatedAt: NOW,
                status,
                workerCount: 1,
                taskCounts: {
                  total: 1,
                  pending: 0,
                  blocked: status === 'blocked' ? 1 : 0,
                  inProgress: status === 'running' ? 1 : 0,
                  completed: 0,
                  failed: 0,
                },
                agents: [],
                timeline: [],
              },
            ],
          }),
        );
      };
      writeMission('A', 'running');
      writeMission('B', 'running');
      writeMission('C', 'blocked');

      const result = await collectAttention({
        cwd: repo,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
      });
      const config: HudConfig = {
        ...DEFAULT_HUD_CONFIG,
        elements: {
          ...DEFAULT_HUD_CONFIG.elements,
          omcLabel: false,
          rateLimits: false,
          model: false,
          cwd: false,
          gitRepo: false,
          gitBranch: false,
          attention: true,
        },
      };
      const context: HudRenderContext = {
        contextPercent: 30,
        modelName: 'claude-sonnet-4-5',
        ralph: null,
        prd: null,
        autopilot: null,
        activeAgents: [],
        todos: [],
        backgroundTasks: [],
        cwd: repo,
        lastSkill: null,
        rateLimitsResult: null,
        customBuckets: null,
        pendingPermission: null,
        thinkingState: null,
        sessionHealth: { durationMinutes: 10, messageCount: 5, health: 'healthy' },
        omcVersion: '4.5.4',
        updateAvailable: null,
        toolCallCount: 0,
        agentCallCount: 0,
        skillCallCount: 0,
        promptTime: null,
        apiKeySource: null,
        profileName: null,
        sessionSummary: null,
        attention: { generatedAt: new Date().toISOString(), cwd: repo, host: result.host, items: result.items, wishes: result.wishes, asks: [] },
      };

      const plain = stripAnsi(await render(context, config));

      expect(result.host).toBe('ok');
      expect(plain).toContain('ATTN 1: C worker-blocked');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Jev element', () => {
  const createJevContext = (jevState: JevLiveState | null): HudRenderContext => ({
    contextPercent: 50,
    modelName: 'claude-sonnet-4-5',
    ralph: null,
    prd: null,
    autopilot: null,
    activeAgents: [],
    todos: [],
    backgroundTasks: [],
    cwd: '/home/user/project',
    lastSkill: null,
    rateLimitsResult: null,
    customBuckets: null,
    pendingPermission: null,
    thinkingState: null,
    sessionHealth: { durationMinutes: 10, messageCount: 5, health: 'healthy' },
    omcVersion: '4.5.4',
    updateAvailable: null,
    toolCallCount: 5,
    agentCallCount: 1,
    skillCallCount: 0,
    promptTime: null,
    apiKeySource: null,
    profileName: null,
    sessionSummary: null,
    jevState,
  });

  const createJevConfig = (jev: boolean, layout?: HudConfig['layout']): HudConfig => ({
    ...DEFAULT_HUD_CONFIG,
    elements: { ...DEFAULT_HUD_CONFIG.elements, omcLabel: true, rateLimits: false, ralph: false, jev },
    layout,
  });

  // The main line as it was before the Jev element existed, written out rather than derived from the current defaults.
  // The next test pins the current list to this one plus 'jev', so any other change to the defaults fails there.
  const beforeJevMain = [
    'omcLabel', 'model', 'effort', 'claudeLabel', 'accountPool', 'enterpriseCost', 'rateLimits', 'customBuckets', 'permission', 'thinking',
    'promptTime', 'session', 'tokens', 'ralph', 'autopilot', 'prd',
    'skills', 'lastSkill', 'contextBar', 'agents', 'background', 'checkQueue',
    'callCounts', 'lastTool', 'sessionSummary',
  ];
  const beforeJevLayout: HudConfig['layout'] = {
    line1: DEFAULT_ELEMENT_ORDER.line1,
    main: beforeJevMain,
    detail: DEFAULT_ELEMENT_ORDER.detail,
  };

  it('adds costForecast after enterpriseCost, then jev and attention as the last elements of the default main line', () => {
    const enterpriseAt = beforeJevMain.indexOf('enterpriseCost') + 1;
    expect(DEFAULT_ELEMENT_ORDER.main).toEqual([
      ...beforeJevMain.slice(0, enterpriseAt),
      'costForecast',
      ...beforeJevMain.slice(enterpriseAt),
      'jev',
      'attention',
    ]);
  });

  // Noon on a fixed local date: the breaker times below are literal, and only Date is faked.
  const NOW = new Date(2026, 11, 7, 12, 0, 0).getTime();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders the same output while no judgment point runs', async () => {
    const before = await render(createJevContext(null), createJevConfig(false, beforeJevLayout));
    expect(await render(createJevContext(null), createJevConfig(true))).toBe(before);

    const allOff: JevLiveState = {
      points: [{ name: 'intent', state: 'off' }],
      breaker: undefined,
      open: undefined,
    };
    expect(await render(createJevContext(allOff), createJevConfig(true))).toBe(before);
  });

  it('shows the point counts and an open breaker in the main line', async () => {
    const until = NOW + 600_000;
    const state: JevLiveState = {
      points: [
        { name: 'intent', state: 'active' },
        { name: 'model-routing', state: 'shadow' },
        { name: 'simplifier-trigger', state: 'off' },
      ],
      breaker: undefined,
      open: { until, reason: 'transient', since: NOW },
    };
    const output = await render(createJevContext(state), createJevConfig(true));

    const mainLine = output.split('\n').find((line) => line.includes('[OMC'));
    expect(mainLine).toContain('jev:1 active 1 shadow');
    expect(mainLine).toContain('breaker open until 12:10');
  });

  it('renders nothing when no point runs, even with an open breaker', () => {
    expect(renderJev(null)).toBeNull();
    expect(
      renderJev({
        points: [{ name: 'intent', state: 'off' }],
        breaker: undefined,
        open: { until: NOW + 1000, reason: 'transient', since: NOW },
      }),
    ).toBeNull();
  });

  it('does not render the element while its switch is off, even while a point runs with an open breaker', async () => {
    const before = await render(createJevContext(null), createJevConfig(false, beforeJevLayout));
    const running: JevLiveState = {
      points: [{ name: 'intent', state: 'active' }],
      breaker: undefined,
      open: { until: NOW + 600_000, reason: 'transient', since: NOW },
    };
    expect(await render(createJevContext(running), createJevConfig(false))).toBe(before);
  });

  it('renders the exact text of the counts, with and without a breaker', () => {
    expect(
      renderJev({
        points: [
          { name: 'intent', state: 'active' },
          { name: 'model-routing', state: 'shadow' },
          { name: 'simplifier-trigger', state: 'shadow' },
        ],
        breaker: undefined,
        open: undefined,
      }),
    ).toBe('jev:1 active 2 shadow');
    expect(
      renderJev({ points: [{ name: 'model-routing', state: 'shadow' }], breaker: undefined, open: undefined }),
    ).toBe('jev:0 active 1 shadow');
  });

  it('colors an open breaker yellow when only low-priority points wait, red otherwise', () => {
    const points: JevLiveState['points'] = [{ name: 'intent', state: 'active' }];
    const low = { until: NOW + 600_000, reason: 'transient', since: NOW, scope: 'low' as const };
    const all = { until: NOW + 600_000, reason: 'transient', since: NOW };
    expect(renderJev({ points, breaker: undefined, open: low })).toBe(`jev:1 active 0 shadow ${yellow('breaker open until 12:10')}`);
    expect(renderJev({ points, breaker: undefined, open: all })).toBe(`jev:1 active 0 shadow ${red('breaker open until 12:10')}`);
  });

  it('adds the local date only when the breaker runs past midnight', () => {
    const points: JevLiveState['points'] = [{ name: 'intent', state: 'active' }];
    const pastMidnight = { until: new Date(2026, 11, 8, 0, 5).getTime(), reason: 'transient', since: NOW };
    expect(stripAnsi(renderJev({ points, breaker: undefined, open: pastMidnight }) ?? '')).toBe(
      'jev:1 active 0 shadow breaker open until 00:05 on 2026-12-08',
    );

    const lateEvening = { until: new Date(2026, 11, 7, 23, 50).getTime(), reason: 'transient', since: NOW };
    const at2340 = new Date(2026, 11, 7, 23, 40).getTime();
    expect(stripAnsi(renderJev({ points, breaker: undefined, open: lateEvening }, at2340) ?? '')).toBe(
      'jev:1 active 0 shadow breaker open until 23:50',
    );
  });

  const openBreakerState = (): JevLiveState => ({
    points: [{ name: 'intent', state: 'active' }],
    breaker: undefined,
    open: { until: NOW + 600_000, reason: 'transient', since: NOW },
  });

  const withWidth = (config: HudConfig, maxWidth: number, wrapMode: 'truncate' | 'wrap'): HudConfig => ({
    ...config,
    maxWidth,
    wrapMode,
    elements: { ...config.elements, maxOutputLines: 12 },
  });

  const plainMainLine = (output: string): string =>
    stripAnsi(output.split('\n').find((line) => stripAnsi(line).includes('[OMC')) ?? '');

  it('truncates the element without cutting an escape sequence, and never exceeds maxWidth', async () => {
    const wide = await render(createJevContext(openBreakerState()), createJevConfig(true));
    const maxWidth = stringWidth(wide.split('\n').find((line) => stripAnsi(line).includes('jev:')) ?? '') - 6;
    const cut = await render(createJevContext(openBreakerState()), withWidth(createJevConfig(true), maxWidth, 'truncate'));

    for (const line of cut.split('\n')) expect(stringWidth(line)).toBeLessThanOrEqual(maxWidth);
    const cutJev = cut.split('\n').find((line) => stripAnsi(line).includes('jev:')) ?? '';
    expect(stripAnsi(cutJev).endsWith('...')).toBe(true);
    // Every escape character starts a complete SGR sequence (ESC [ digits and semicolons, then m).
    expect(cutJev.split('\u001b').slice(1).every((part) => /^\[[0-9;]*m/.test(part))).toBe(true);
  });

  it('wraps the element as one piece in wrap mode, and no line exceeds maxWidth', async () => {
    const output = await render(createJevContext(openBreakerState()), withWidth(createJevConfig(true), 60, 'wrap'));

    for (const line of output.split('\n')) expect(stringWidth(line)).toBeLessThanOrEqual(60);
    expect(
      output.split('\n').some((line) => stripAnsi(line).includes('jev:1 active 0 shadow breaker open until 12:10')),
    ).toBe(true);
  });

  it('places the element where elementOrder lists it, and after the listed elements when it is not listed', async () => {
    const listed = plainMainLine(
      await render(createJevContext(openBreakerState()), { ...createJevConfig(true), elementOrder: ['jev'] }),
    );
    expect(listed.indexOf('jev:')).toBeGreaterThanOrEqual(0);
    expect(listed.indexOf('jev:')).toBeLessThan(listed.indexOf('[OMC'));

    const unlisted = plainMainLine(
      await render(createJevContext(openBreakerState()), { ...createJevConfig(true), elementOrder: ['omcLabel'] }),
    );
    expect(unlisted).toContain('jev:1 active 0 shadow');
    expect(unlisted.indexOf('jev:')).toBeGreaterThan(unlisted.indexOf('[OMC'));
  });

  it('shows the element under layout.main only when layout.main lists it', async () => {
    const layoutWith = (main: string[]): HudConfig =>
      createJevConfig(true, { line1: DEFAULT_ELEMENT_ORDER.line1, main, detail: DEFAULT_ELEMENT_ORDER.detail });

    expect(plainMainLine(await render(createJevContext(openBreakerState()), layoutWith(['omcLabel', 'model'])))).not.toContain('jev:');
    expect(plainMainLine(await render(createJevContext(openBreakerState()), layoutWith(['omcLabel', 'jev'])))).toContain(
      'jev:1 active 0 shadow',
    );
  });

  it('renders plain ASCII text once the color codes are removed', () => {
    const points: JevLiveState['points'] = [{ name: 'intent', state: 'active' }];
    const low = { until: NOW + 600_000, reason: 'transient', since: NOW, scope: 'low' as const };
    const text = stripAnsi(renderJev({ points, breaker: undefined, open: low }) ?? '');
    expect(text).toMatch(/^[\x20-\x7e]+$/);
  });
});

describe('cost forecast element', () => {
  const forecast: CostForecastView = {
    spentCents: 100,
    done: 2,
    total: 5,
    forecastCents: 235,
    overCeiling: false,
    suggestCheaperModel: false,
  };

  const createCostContext = (costForecast: CostForecastView | null): HudRenderContext => ({
    contextPercent: 50,
    modelName: 'claude-sonnet-4-5',
    ralph: null,
    prd: null,
    autopilot: null,
    activeAgents: [],
    todos: [],
    backgroundTasks: [],
    cwd: '/home/user/project',
    lastSkill: null,
    rateLimitsResult: null,
    customBuckets: null,
    pendingPermission: null,
    thinkingState: null,
    sessionHealth: { durationMinutes: 10, messageCount: 5, health: 'healthy' },
    omcVersion: '4.5.4',
    updateAvailable: null,
    toolCallCount: 5,
    agentCallCount: 1,
    skillCallCount: 0,
    promptTime: null,
    apiKeySource: null,
    profileName: null,
    sessionSummary: null,
    costForecast,
  });

  const costConfig = (): HudConfig => ({
    ...DEFAULT_HUD_CONFIG,
    elements: { ...DEFAULT_HUD_CONFIG.elements, omcLabel: true, rateLimits: false, ralph: false, jev: false },
  });

  it('renders the view on the main line when the context carries one', async () => {
    const output = stripAnsi(await render(createCostContext(forecast), costConfig()));
    expect(output).toContain('$1.00 -> ~$2.35 (2/5)');
  });

  it('renders no cost forecast when the context carries none', async () => {
    const output = stripAnsi(await render(createCostContext(null), costConfig()));
    expect(output).not.toContain('(2/5)');
  });
});
