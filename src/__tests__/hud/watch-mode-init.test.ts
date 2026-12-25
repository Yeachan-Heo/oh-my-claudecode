import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OMC_HUD_UNBUILT_VERSION_ENV } from '../../lib/env-vars.js';
import type { TodoItem } from '../../hud/types.js';

function makeStdin(
  withRateLimits = false,
  rateLimitOverrides: Partial<{
    fiveHourPercent: number | null;
    weeklyPercent: number | null;
    fiveHourResetAt: number | null;
    weeklyResetAt: number | null;
  }> = {},
) {
  const fiveHourPercent = 'fiveHourPercent' in rateLimitOverrides ? rateLimitOverrides.fiveHourPercent : 11;
  const weeklyPercent = 'weeklyPercent' in rateLimitOverrides ? rateLimitOverrides.weeklyPercent : 2;
  const fiveHourResetAt = 'fiveHourResetAt' in rateLimitOverrides ? rateLimitOverrides.fiveHourResetAt : 1776348000;
  const weeklyResetAt = 'weeklyResetAt' in rateLimitOverrides ? rateLimitOverrides.weeklyResetAt : 1776916800;

  return {
    cwd: '/tmp/worktree',
    transcript_path: '/tmp/worktree/transcript.jsonl',
    model: { id: 'claude-test' },
    context_window: {
      used_percentage: 12,
      current_usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
      context_window_size: 100,
    },
    ...(withRateLimits
      ? {
          rate_limits: {
            five_hour: {
              used_percentage: fiveHourPercent,
              resets_at: fiveHourResetAt,
            },
            seven_day: {
              used_percentage: weeklyPercent,
              resets_at: weeklyResetAt,
            },
          },
        }
      : {}),
  };
}

function makeConfig(rateLimits = false, missionBoardEnabled = false, jev = false) {
  return {
    preset: 'focused',
    elements: {
      rateLimits,
      jev,
      apiKeySource: false,
      safeMode: false,
      missionBoard: missionBoardEnabled,
    },
    thresholds: {
      contextWarning: 70,
      contextCritical: 85,
    },
    staleTaskThresholdMinutes: 30,
    contextLimitWarning: {
      autoCompact: false,
      threshold: 90,
    },
    missionBoard: {
      enabled: missionBoardEnabled,
    },
    usageApiPollIntervalMs: 300000,
  } as const;
}

describe('HUD watch mode initialization', () => {
  const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  let initializeHUDState: ReturnType<typeof vi.fn>;
  let readRalphStateForHud: ReturnType<typeof vi.fn>;
  let readAutopilotStateForHud: ReturnType<typeof vi.fn>;
  let readJevStateForHud: ReturnType<typeof vi.fn>;
  let getUsage: ReturnType<typeof vi.fn>;
  let refreshMissionBoardState: ReturnType<typeof vi.fn>;
  let render: ReturnType<typeof vi.fn>;
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  async function importHudModule(
    overrides: {
      config?: ReturnType<typeof makeConfig>;
      stdin?: ReturnType<typeof makeStdin>;
      getUsageResult?: unknown;
      settings?: Record<string, unknown> | null;
      todos?: TodoItem[];
    } = {},
  ) {
    vi.resetModules();
    const stdin = overrides.stdin ?? makeStdin();
    const config = overrides.config ?? makeConfig();
    const settings = overrides.settings ?? null;

    initializeHUDState = vi.fn(async () => {});
    readRalphStateForHud = vi.fn(() => null);
    readAutopilotStateForHud = vi.fn(() => null);
    readJevStateForHud = vi.fn(() => null);
    getUsage = vi.fn(async () => overrides.getUsageResult ?? null);
    refreshMissionBoardState = vi.fn(async () => null);
    render = vi.fn(async () => '[HUD] ok');

    vi.doMock('../../hud/stdin.js', () => ({
      readStdin: vi.fn(async () => null),
      writeStdinCache: vi.fn(),
      readStdinCache: vi.fn(() => stdin),
      getContextPercent: vi.fn(() => 12),
      getModelId: vi.fn(() => 'claude-test'),
      getEffortLevel: vi.fn(() => null),
      getModelName: vi.fn(() => 'claude-test'),
      getRateLimitsFromStdin: vi.fn((value) => {
        const fiveHour = value.rate_limits?.five_hour?.used_percentage;
        const sevenDay = value.rate_limits?.seven_day?.used_percentage;
        const rateLimits: {
          fiveHourPercent?: number;
          weeklyPercent?: number;
          fiveHourResetsAt?: Date | null;
          weeklyResetsAt?: Date | null;
        } = {};
        if (fiveHour != null) {
          rateLimits.fiveHourPercent = fiveHour;
          const resetsAt = value.rate_limits?.five_hour?.resets_at;
          rateLimits.fiveHourResetsAt = resetsAt == null ? null : new Date(resetsAt * 1000);
        }
        if (sevenDay != null) {
          rateLimits.weeklyPercent = sevenDay;
          const resetsAt = value.rate_limits?.seven_day?.resets_at;
          rateLimits.weeklyResetsAt = resetsAt == null ? null : new Date(resetsAt * 1000);
        }
        return Object.keys(rateLimits).length > 0 ? rateLimits : null;
      }),
      stabilizeContextPercent: vi.fn((value) => value),
    }));

    vi.doMock('../../hud/transcript.js', () => ({
      parseTranscript: vi.fn(async () => ({
        agents: [],
        todos: overrides.todos ?? [],
        lastActivatedSkill: null,
        pendingPermission: null,
        thinkingState: null,
        toolCallCount: 0,
        agentCallCount: 0,
        skillCallCount: 0,
        sessionStart: null,
      })),
    }));

    vi.doMock('../../hud/state.js', () => ({
      initializeHUDState,
      readHudConfig: vi.fn(() => config),
      readHudConfigWithSettings: vi.fn(() => ({ config, settings })),
      readHudState: vi.fn(() => null),
      getRunningTasks: vi.fn(() => []),
      writeHudState: vi.fn(() => true),
    }));

    vi.doMock('../../hud/omc-state.js', () => ({
      readRalphStateForHud,
      readPrdStateForHud: vi.fn(() => null),
      readAutopilotStateForHud,
      readJevStateForHud,
    }));

    vi.doMock('../../hud/usage-api.js', () => ({
      getUsage,
      getSubscriptionInfo: vi.fn(() => ({
        subscriptionType: null,
        rateLimitTier: null,
      })),
    }));
    vi.doMock('../../hud/custom-rate-provider.js', () => ({
      executeCustomProvider: vi.fn(async () => null),
    }));
    vi.doMock('../../hud/render.js', async () => ({
      render,
      alignHudOutput: (await vi.importActual<typeof import('../../hud/render.js')>('../../hud/render.js')).alignHudOutput,
    }));
    vi.doMock('../../hud/elements/api-key-source.js', () => ({
      detectApiKeySource: vi.fn(() => null),
    }));
    vi.doMock('../../hud/mission-board.js', async () => ({
      ...(await vi.importActual<typeof import('../../hud/mission-board.js')>('../../hud/mission-board.js')),
      refreshMissionBoardState,
    }));
    vi.doMock('../../hud/sanitize.js', () => ({
      sanitizeOutput: vi.fn((value: string) => value),
    }));
    vi.doMock('../../lib/version.js', () => ({
      getRuntimePackageVersion: vi.fn(() => '4.7.9'),
    }));
    vi.doMock('../../features/auto-update.js', () => ({
      compareVersions: vi.fn(() => 0),
    }));
    vi.doMock('../../lib/worktree-paths.js', () => ({
      resolveToWorktreeRoot: vi.fn((cwd?: string) => cwd ?? '/tmp/worktree'),
      resolveTranscriptPath: vi.fn((transcriptPath?: string) => transcriptPath),
      getOmcRoot: vi.fn(() => '/tmp/worktree/.omc'),
      resolveSessionStateAnchor: (directory: string) => directory,
      resolveSessionStatePaths: vi.fn(
        (_name: string, sessionId: string | undefined, root: string, options: { fileName: string }) => {
          const path = `${root}/.omc/state/${sessionId ? `sessions/${sessionId}/` : ''}${options.fileName}`;
          return { sessionScoped: path, effectiveWrite: path };
        },
      ),
      withWorktreePathRenderScope: vi.fn((callback: () => unknown) => callback()),
    }));

    return import('../../hud/index.js');
  }

  // An account session is recognised by OMC_ACCOUNTS_STATE_DIR: each case starts without it, and the value the process already had is put back afterwards.
  let savedStateDir: string | undefined;
  beforeEach(() => {
    Object.defineProperty(process.stdin, 'isTTY', {
      configurable: true,
      value: true,
    });
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    savedStateDir = process.env.OMC_ACCOUNTS_STATE_DIR;
    delete process.env.OMC_ACCOUNTS_STATE_DIR;
  });

  afterEach(() => {
    if (savedStateDir === undefined) delete process.env.OMC_ACCOUNTS_STATE_DIR;
    else process.env.OMC_ACCOUNTS_STATE_DIR = savedStateDir;
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock('../../hud/stdin.js');
    vi.doUnmock('../../hud/transcript.js');
    vi.doUnmock('../../hud/state.js');
    vi.doUnmock('../../hud/omc-state.js');
    vi.doUnmock('../../hud/usage-api.js');
    vi.doUnmock('../../hud/custom-rate-provider.js');
    vi.doUnmock('../../hud/render.js');
    vi.doUnmock('../../hud/elements/api-key-source.js');
    vi.doUnmock('../../hud/mission-board.js');
    vi.doUnmock('../../hud/sanitize.js');
    vi.doUnmock('../../lib/version.js');
    vi.doUnmock('../../features/auto-update.js');
    vi.doUnmock('../../lib/worktree-paths.js');
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    if (originalIsTTY) {
      Object.defineProperty(process.stdin, 'isTTY', originalIsTTY);
    }
  });

  it('passes the settings object that the HUD config read to the Jev state', async () => {
    const settings = { env: { TYPESAFE_API_KEY: 'tsk-test-key', OMC_JEV: 'skill-trigger:active' } };
    const hud = await importHudModule({ config: makeConfig(false, false, true), settings });

    await hud.main(true, false);

    expect(readJevStateForHud).toHaveBeenCalledWith(expect.anything(), expect.any(Number), settings);
  });

  it('does not read the Jev state while the element is switched off', async () => {
    const hud = await importHudModule({ config: makeConfig(false, false, false), settings: {} });

    await hud.main(true, false);

    expect(readJevStateForHud).not.toHaveBeenCalled();
  });

  describe('cost forecast element', () => {
    const sessionId = 'cost-forecast-session';
    const forecastTodos: TodoItem[] = [
      { content: 'a', status: 'completed' },
      { content: 'b', status: 'completed' },
      { content: 'c', status: 'pending' },
    ];
    const originalCostForecast = process.env.OMC_COST_FORECAST;
    let cwdDir: string;

    const costStdin = () =>
      ({
        ...makeStdin(),
        cwd: cwdDir,
        session_id: sessionId,
        cost: { total_cost_usd: 1.5 },
      }) as ReturnType<typeof makeStdin>;
    const statePath = () => join(cwdDir, '.omc', 'state', 'sessions', sessionId, 'hud-cost.json');

    beforeEach(() => {
      cwdDir = mkdtempSync(join(tmpdir(), 'omc-hud-cost-'));
      delete process.env.OMC_COST_FORECAST;
    });

    afterEach(() => {
      if (originalCostForecast === undefined) delete process.env.OMC_COST_FORECAST;
      else process.env.OMC_COST_FORECAST = originalCostForecast;
      rmSync(cwdDir, { recursive: true, force: true });
    });

    it('computes nothing and writes no state while the element is off', async () => {
      const hud = await importHudModule({ stdin: costStdin(), todos: forecastTodos });

      await hud.main(true, false);

      expect(render).toHaveBeenCalledWith(expect.objectContaining({ costForecast: null }), expect.anything());
      expect(existsSync(statePath())).toBe(false);
    });

    it('reads the cost, the todos and the session id from stdin when OMC_COST_FORECAST=1', async () => {
      process.env.OMC_COST_FORECAST = '1';
      const hud = await importHudModule({ stdin: costStdin(), todos: forecastTodos });

      await hud.main(true, false);

      expect(render).toHaveBeenCalledWith(
        expect.objectContaining({
          costForecast: expect.objectContaining({ spentCents: 150, done: 2, total: 3, forecastCents: null }),
        }),
        expect.anything(),
      );
      expect(existsSync(statePath())).toBe(true);
    });
  });

  it('passes the status-line session_id to render (#5293)', async () => {
    const hud = await importHudModule({ stdin: { ...makeStdin(), session_id: 'abcd1234-5678' } as ReturnType<typeof makeStdin> });

    await hud.main(true, false);

    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'abcd1234-5678' }),
      expect.anything(),
    );
  });

  it('skips HUD initialization during watch polls after the first render', async () => {
    const hud = await importHudModule();
    initializeHUDState.mockClear();

    await hud.main(true, true);

    expect(initializeHUDState).not.toHaveBeenCalled();
  });

  it('still initializes HUD state for the first watch render', async () => {
    const hud = await importHudModule();
    initializeHUDState.mockClear();

    await hud.main(true, false);

    expect(initializeHUDState).toHaveBeenCalledTimes(1);
  });

  it('passes resolved cwd to initializeHUDState instead of defaulting to process.cwd()', async () => {
    const hud = await importHudModule();
    initializeHUDState.mockClear();

    await hud.main(true, false);

    // initializeHUDState must receive the resolved cwd from stdin, not undefined/process.cwd()
    expect(initializeHUDState).toHaveBeenCalledWith('/tmp/worktree', undefined);
  });

  it('passes the current session id to OMC state readers', async () => {
    const stdin = makeStdin();
    stdin.transcript_path = '/tmp/worktree/transcripts/123e4567-e89b-12d3-a456-426614174000.jsonl';
    const hud = await importHudModule({ stdin });

    await hud.main(true, false);

    expect(readRalphStateForHud).toHaveBeenCalledWith('/tmp/worktree', '123e4567-e89b-12d3-a456-426614174000');
    expect(readAutopilotStateForHud).toHaveBeenCalledWith('/tmp/worktree', '123e4567-e89b-12d3-a456-426614174000');
  });

  it('passes the current session id to the mission board reader', async () => {
    const stdin = makeStdin();
    stdin.transcript_path = '/tmp/worktree/transcripts/123e4567-e89b-12d3-a456-426614174000.jsonl';
    const hud = await importHudModule({ stdin, config: makeConfig(false, true) });

    await hud.main(true, false);

    // Without the session id the reader falls back to a per-process scratch id and
    // always renders an empty board.
    expect(refreshMissionBoardState).toHaveBeenCalledWith(
      '/tmp/worktree',
      { enabled: true },
      '123e4567-e89b-12d3-a456-426614174000',
    );
  });

  it('gives the transcript parser a per-session checkpoint for the call counts', async () => {
    const stdin = makeStdin();
    stdin.transcript_path = '/tmp/worktree/transcripts/123e4567-e89b-12d3-a456-426614174000.jsonl';
    const hud = await importHudModule({ stdin });
    const { parseTranscript } = await import('../../hud/transcript.js');

    await hud.main(true, false);

    expect(parseTranscript).toHaveBeenCalledWith(stdin.transcript_path, expect.objectContaining({
      callCountStatePath:
        '/tmp/worktree/.omc/state/sessions/123e4567-e89b-12d3-a456-426614174000/hud-call-counts.json',
    }));
  });

  it('merges stdin generic rate limits over usage API data when available', async () => {
    const hud = await importHudModule({
      config: makeConfig(true),
      stdin: makeStdin(true),
      getUsageResult: {
        rateLimits: {
          fiveHourPercent: 55,
          weeklyPercent: 10,
          fiveHourResetsAt: new Date((1776348000 - 5 * 60 * 60) * 1000),
          weeklyResetsAt: new Date((1776916800 - 7 * 24 * 60 * 60) * 1000),
          sonnetWeeklyPercent: 44,
          sonnetWeeklyResetsAt: new Date(1777200000 * 1000),
          opusWeeklyPercent: 7,
          opusWeeklyResetsAt: new Date(1777300000 * 1000),
          extraUsagePercent: 3,
          extraUsageSpentUsd: 1.25,
          extraUsageLimitUsd: 10,
        },
        error: 'network',
        stale: true,
      },
    });

    await hud.main(true, false);

    expect(getUsage).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({
        rateLimitsResult: {
          rateLimits: {
            fiveHourPercent: 11,
            weeklyPercent: 2,
            fiveHourResetsAt: new Date(1776348000 * 1000),
            weeklyResetsAt: new Date(1776916800 * 1000),
            sonnetWeeklyPercent: 44,
            sonnetWeeklyResetsAt: new Date(1777200000 * 1000),
            opusWeeklyPercent: 7,
            opusWeeklyResetsAt: new Date(1777300000 * 1000),
            extraUsagePercent: 3,
            extraUsageSpentUsd: 1.25,
            extraUsageLimitUsd: 10,
          },
          error: 'network',
          stale: true,
        },
      }),
      expect.anything(),
    );
  });

  it('falls back to stdin rate limits when usage API returns no rate limits', async () => {
    const hud = await importHudModule({
      config: makeConfig(true),
      stdin: makeStdin(true),
      getUsageResult: { rateLimits: null, error: 'no_credentials' },
    });

    await hud.main(true, false);

    expect(getUsage).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({
        rateLimitsResult: {
          rateLimits: {
            fiveHourPercent: 11,
            weeklyPercent: 2,
            fiveHourResetsAt: new Date(1776348000 * 1000),
            weeklyResetsAt: new Date(1776916800 * 1000),
          },
          error: 'no_credentials',
        },
      }),
      expect.anything(),
    );
  });

  it.each([-60_000, 60_000])(
    'uses the higher usage API percentage at the exact %s ms window boundary for stale results',
    async (resetDeltaMs) => {
      const hud = await importHudModule({
        config: makeConfig(true),
        stdin: makeStdin(true),
        getUsageResult: {
          rateLimits: {
            fiveHourPercent: 41,
            weeklyPercent: 1,
            // Exactly 60 seconds remains inside the same-window tolerance.
            fiveHourResetsAt: new Date(1776348000 * 1000 + resetDeltaMs),
            weeklyResetsAt: new Date(1776916800 * 1000),
          },
          error: 'network',
          stale: true,
        },
      });

      await hud.main(true, false);

      expect(render).toHaveBeenCalledWith(
        expect.objectContaining({
          rateLimitsResult: {
            rateLimits: {
              fiveHourPercent: 41,
              weeklyPercent: 2,
              fiveHourResetsAt: new Date(1776348000 * 1000),
              weeklyResetsAt: new Date(1776916800 * 1000),
            },
            error: 'network',
            stale: true,
          },
        }),
        expect.anything(),
      );
    },
  );

  it.each([
    ['without the gateway', undefined, false],
    ['through the gateway', 'anthropic', true],
  ])('an account session %s neither calls the usage API nor uses stdin rate limits, and shows the pool view', async (_, marker, gatewayDown) => {
    // The state directory sits in a fresh parent: the gateway directory is its sibling `proxy`, so no gateway of the host's tmp directory is read.
    // OMC_PROVIDER_PROXY_DIR of the host (a running provider gateway) is set aside for the case.
    // The gateway state is reported only for a gateway session, which the launcher marks with OMC_ACCOUNT_POOL; the marker of the host is set aside.
    const parent = mkdtempSync(join(tmpdir(), 'omc-hud-account-session-'));
    const accountsDir = join(parent, 'accounts');
    mkdirSync(accountsDir);
    const savedProxyDir = process.env.OMC_PROVIDER_PROXY_DIR;
    const savedAccountPool = process.env.OMC_ACCOUNT_POOL;
    delete process.env.OMC_PROVIDER_PROXY_DIR;
    if (marker === undefined) delete process.env.OMC_ACCOUNT_POOL;
    else process.env.OMC_ACCOUNT_POOL = marker;
    writeFileSync(
      join(accountsDir, 'state.json'),
      JSON.stringify({ sessions: { 'session-1': { account: 'b', lastSeen: 1 } }, bench: { accounts: {}, models: {} } }),
    );
    process.env.OMC_ACCOUNTS_STATE_DIR = accountsDir;
    // The launcher marks a session that runs through the account gateway with OMC_ACCOUNT_POOL; only such a session reports the gateway state.
    process.env.OMC_ACCOUNT_POOL = 'anthropic';
    try {
      const hud = await importHudModule({
        config: makeConfig(true),
        stdin: { ...makeStdin(true), session_id: 'session-1' } as ReturnType<typeof makeStdin>,
        getUsageResult: { rateLimits: { fiveHourPercent: 90, weeklyPercent: 85, fiveHourResetsAt: null, weeklyResetsAt: null } },
      });

      await hud.main(true, false);

      expect(getUsage).not.toHaveBeenCalled();
      expect(render).toHaveBeenCalledWith(
        expect.objectContaining({
          rateLimitsResult: null,
          accountSession: true,
          accountPool: expect.objectContaining({ accountId: 'b', mode: 'auto', gatewayDown }),
        }),
        expect.anything(),
      );
    } finally {
      delete process.env.OMC_ACCOUNTS_STATE_DIR;
      if (savedAccountPool === undefined) delete process.env.OMC_ACCOUNT_POOL;
      else process.env.OMC_ACCOUNT_POOL = savedAccountPool;
      if (savedProxyDir === undefined) delete process.env.OMC_PROVIDER_PROXY_DIR;
      else process.env.OMC_PROVIDER_PROXY_DIR = savedProxyDir;
      if (savedAccountPool === undefined) delete process.env.OMC_ACCOUNT_POOL;
      else process.env.OMC_ACCOUNT_POOL = savedAccountPool;
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('an account session with the pool element off reads no journal, and still says it is an account session (no login label, no stdin limits)', async () => {
    const accountsDir = mkdtempSync(join(tmpdir(), 'omc-hud-account-off-'));
    writeFileSync(join(accountsDir, 'state.json'), JSON.stringify({ sessions: { 'session-1': { account: 'b', lastSeen: 1 } }, bench: { accounts: {}, models: {} } }));
    writeFileSync(join(accountsDir, 'journal.jsonl'), 'not read\n');
    process.env.OMC_ACCOUNTS_STATE_DIR = accountsDir;
    try {
      const base = makeConfig(true);
      const config = { ...base, elements: { ...base.elements, accountPool: false } };
      const hud = await importHudModule({
        config,
        stdin: { ...makeStdin(true), session_id: 'session-1' } as ReturnType<typeof makeStdin>,
      });

      await hud.main(true, false);

      expect(render).toHaveBeenCalledWith(
        expect.objectContaining({ accountPool: null, accountSession: true, rateLimitsResult: null }),
        expect.anything(),
      );
    } finally {
      delete process.env.OMC_ACCOUNTS_STATE_DIR;
      rmSync(accountsDir, { recursive: true, force: true });
    }
  });

  it('keeps stdin values when the usage API is still on the previous window', async () => {
    const hud = await importHudModule({
      config: makeConfig(true),
      stdin: makeStdin(true),
      getUsageResult: {
        rateLimits: {
          fiveHourPercent: 90,
          weeklyPercent: 85,
          fiveHourResetsAt: new Date((1776348000 - 5 * 60 * 60) * 1000),
          weeklyResetsAt: new Date((1776916800 - 7 * 24 * 60 * 60) * 1000),
        },
      },
    });

    await hud.main(true, false);

    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({
        rateLimitsResult: {
          rateLimits: {
            fiveHourPercent: 11,
            weeklyPercent: 2,
            fiveHourResetsAt: new Date(1776348000 * 1000),
            weeklyResetsAt: new Date(1776916800 * 1000),
          },
        },
      }),
      expect.anything(),
    );
  });

  it('keeps stdin values when its reset timestamps are older than the API window', async () => {
    const hud = await importHudModule({
      config: makeConfig(true),
      stdin: makeStdin(true, {
        fiveHourResetAt: 1776348000 - 5 * 60 * 60,
        weeklyResetAt: 1776916800 - 7 * 24 * 60 * 60,
      }),
      getUsageResult: {
        rateLimits: {
          fiveHourPercent: 3,
          weeklyPercent: 1,
          fiveHourResetsAt: new Date(1776348000 * 1000),
          weeklyResetsAt: new Date(1776916800 * 1000),
        },
      },
    });

    await hud.main(true, false);

    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({
        rateLimitsResult: {
          rateLimits: {
            fiveHourPercent: 11,
            weeklyPercent: 2,
            fiveHourResetsAt: new Date((1776348000 - 5 * 60 * 60) * 1000),
            weeklyResetsAt: new Date((1776916800 - 7 * 24 * 60 * 60) * 1000),
          },
        },
      }),
      expect.anything(),
    );
  });

  it.each([undefined, null])(
    'preserves API buckets when stdin percentage is %s and falls back when API reset is null',
    async (fiveHourPercent) => {
      const hud = await importHudModule({
        config: makeConfig(true),
        stdin: makeStdin(true, { fiveHourPercent }),
        getUsageResult: {
          rateLimits: {
            fiveHourPercent: 88,
            fiveHourResetsAt: new Date(1776348000 * 1000),
            weeklyPercent: 99,
            weeklyResetsAt: null,
            sonnetWeeklyPercent: 44,
            opusWeeklyPercent: 7,
            extraUsagePercent: 3,
          },
        },
      });

      await hud.main(true, false);

      expect(render).toHaveBeenCalledWith(
        expect.objectContaining({
          rateLimitsResult: {
            rateLimits: {
              fiveHourPercent: 88,
              fiveHourResetsAt: new Date(1776348000 * 1000),
              weeklyPercent: 2,
              weeklyResetsAt: new Date(1776916800 * 1000),
              sonnetWeeklyPercent: 44,
              opusWeeklyPercent: 7,
              extraUsagePercent: 3,
            },
          },
        }),
        expect.anything(),
      );
    },
  );

  it('falls back to the usage API when stdin omits rate limits', async () => {
    const hud = await importHudModule({
      config: makeConfig(true),
      getUsageResult: {
        rateLimits: { fiveHourPercent: 55, weeklyPercent: 10 },
      },
    });

    await hud.main(true, false);

    expect(getUsage).toHaveBeenCalledTimes(1);
  });

  describe('newer installed version the HUD wrapper skipped as unbuilt', () => {
    const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const originalUnbuiltVersion = process.env[OMC_HUD_UNBUILT_VERSION_ENV];
    let configDir: string;

    function writeUpdateCheckCache(latestVersion: string): void {
      mkdirSync(join(configDir, '.omc'), { recursive: true });
      writeFileSync(
        join(configDir, '.omc', 'update-check.json'),
        JSON.stringify({ latestVersion, source: 'marketplace' }),
      );
    }

    function restoreEnv(name: string, value: string | undefined): void {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }

    beforeEach(() => {
      configDir = mkdtempSync(join(tmpdir(), 'omc-hud-unbuilt-'));
      process.env.CLAUDE_CONFIG_DIR = configDir;
      delete process.env[OMC_HUD_UNBUILT_VERSION_ENV];
    });

    afterEach(() => {
      restoreEnv('CLAUDE_CONFIG_DIR', originalConfigDir);
      restoreEnv(OMC_HUD_UNBUILT_VERSION_ENV, originalUnbuiltVersion);
      rmSync(configDir, { recursive: true, force: true });
    });

    it('reports it as unbuilt instead of advertising it as an update', async () => {
      writeUpdateCheckCache('4.8.0');
      process.env[OMC_HUD_UNBUILT_VERSION_ENV] = '4.8.0';
      const hud = await importHudModule();

      await hud.main(true, false);

      expect(render).toHaveBeenCalledWith(
        expect.objectContaining({
          omcVersion: '4.7.9',
          updateAvailable: null,
          omcUnbuiltVersion: '4.8.0',
          omcUpdateSource: 'marketplace',
        }),
        expect.anything(),
      );
    });

    it('still reports it when the update-check cache is missing', async () => {
      process.env[OMC_HUD_UNBUILT_VERSION_ENV] = '4.8.0';
      const hud = await importHudModule();

      await hud.main(true, false);

      expect(render).toHaveBeenCalledWith(
        expect.objectContaining({ updateAvailable: null, omcUnbuiltVersion: '4.8.0' }),
        expect.anything(),
      );
    });

    it('advertises the cached latest version when the wrapper skipped nothing', async () => {
      writeUpdateCheckCache('4.8.0');
      const hud = await importHudModule();

      await hud.main(true, false);

      expect(render).toHaveBeenCalledWith(
        expect.objectContaining({ updateAvailable: '4.8.0', omcUnbuiltVersion: null }),
        expect.anything(),
      );
    });
  });
});
