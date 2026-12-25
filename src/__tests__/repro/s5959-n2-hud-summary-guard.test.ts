/**
 * Reproduction of the hud finding D03763 (review range s5959-n2): the guard that stops the HUD from starting another
 * `claude -p` session summary lives only in the memory of one HUD process. Each status-line refresh runs a new HUD
 * process, so the guard resets and the next refresh starts another summary. The correct behavior is one summary
 * spawn across two HUD processes within the throttle window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { spawnMock, STDIN } = vi.hoisted(() => ({
  spawnMock: vi.fn(() => ({ pid: 4242, unref: () => undefined, on: () => undefined })),
  STDIN: {
    session_id: 'sess-s5959n2',
    cwd: '/tmp/worktree',
    transcript_path: '/tmp/worktree/transcript.jsonl',
    model: { id: 'claude-test' },
    context_window: { used_percentage: 12, context_window_size: 100 },
  },
}));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: spawnMock,
}));

const CONFIG = {
  preset: 'focused',
  elements: { rateLimits: false, jev: false, apiKeySource: false, safeMode: false, missionBoard: false, sessionSummary: true },
  thresholds: { contextWarning: 70, contextCritical: 85 },
  staleTaskThresholdMinutes: 30,
  contextLimitWarning: { autoCompact: false, threshold: 90 },
  missionBoard: { enabled: false },
  usageApiPollIntervalMs: 300000,
};

/** Imports the HUD module as a fresh instance, the way a new HUD process would load it. */
async function importHudProcess() {
  vi.resetModules();
  vi.doMock('../../hud/stdin.js', () => ({
    readStdin: vi.fn(async () => null),
    writeStdinCache: vi.fn(),
    readStdinCache: vi.fn(() => STDIN),
    getContextPercent: vi.fn(() => 12),
    getModelId: vi.fn(() => 'claude-test'),
    getEffortLevel: vi.fn(() => null),
    getModelName: vi.fn(() => 'claude-test'),
    getRateLimitsFromStdin: vi.fn(() => null),
    stabilizeContextPercent: vi.fn((value: unknown) => value),
  }));
  vi.doMock('../../hud/transcript.js', () => ({
    parseTranscript: vi.fn(async () => ({
      agents: [],
      todos: [],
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
    initializeHUDState: vi.fn(async () => {}),
    readHudConfig: vi.fn(() => CONFIG),
    readHudConfigWithSettings: vi.fn(() => ({ config: CONFIG, settings: null })),
    readHudState: vi.fn(() => null),
    getRunningTasks: vi.fn(() => []),
    writeHudState: vi.fn(() => true),
  }));
  vi.doMock('../../hud/omc-state.js', () => ({
    readRalphStateForHud: vi.fn(() => null),
    readPrdStateForHud: vi.fn(() => null),
    readAutopilotStateForHud: vi.fn(() => null),
    readJevStateForHud: vi.fn(() => null),
  }));
  // No network: the usage API and the custom provider are stubbed.
  vi.doMock('../../hud/usage-api.js', () => ({
    getUsage: vi.fn(async () => null),
    getSubscriptionInfo: vi.fn(() => ({ subscriptionType: null, rateLimitTier: null })),
  }));
  vi.doMock('../../hud/custom-rate-provider.js', () => ({
    executeCustomProvider: vi.fn(async () => null),
  }));
  vi.doMock('../../hud/render.js', async () => ({
    render: vi.fn(async () => '[HUD] ok'),
    alignHudOutput: (await vi.importActual<typeof import('../../hud/render.js')>('../../hud/render.js')).alignHudOutput,
  }));
  vi.doMock('../../hud/elements/api-key-source.js', () => ({
    detectApiKeySource: vi.fn(() => null),
  }));
  vi.doMock('../../hud/mission-board.js', async () => ({
    ...(await vi.importActual<typeof import('../../hud/mission-board.js')>('../../hud/mission-board.js')),
    refreshMissionBoardState: vi.fn(async () => null),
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

function summarySpawnCount(): number {
  return spawnMock.mock.calls.filter((call) => JSON.stringify(call).includes('session-summary.mjs')).length;
}

describe('[D03763] HUD session summary spawn guard across HUD processes (s5959-n2)', () => {
  let tempRoot = '';

  beforeEach(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 's5959n2-hud-'));
    const { getOmcRoot } = await import('../../lib/worktree-paths.js');
    vi.mocked(getOmcRoot).mockReturnValue(join(tempRoot, '.omc'));
    spawnMock.mockClear();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('[D03763] two HUD processes within the throttle window start one session summary, not two', async () => {
    const firstProcess = await importHudProcess();
    await firstProcess.main(false, true);
    expect(summarySpawnCount()).toBe(1);

    const secondProcess = await importHudProcess();
    await secondProcess.main(false, true);

    expect(summarySpawnCount()).toBe(1);
  });
});
