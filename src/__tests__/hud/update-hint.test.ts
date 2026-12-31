import { describe, it, expect, vi } from 'vitest';
import {
  isAgentCliUpdateCheckEnabled,
  renderUpdateHints,
  resolveOmcUpdateState,
  updatesLine,
} from '../../hud/elements/update-hint.js';
import { render } from '../../hud/render.js';
import { DEFAULT_HUD_CONFIG } from '../../hud/types.js';
import type { HudRenderContext, HudConfig } from '../../hud/types.js';
import type { AgentCliUpdateState } from '../../features/agent-cli-updates/state.js';

// Keep the OMC banner deterministic: the test checkout would otherwise be
// detected as a local install and append an "L" suffix.
vi.mock('../../lib/version.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/version.js')>()),
  isRuntimePackageLocal: () => false,
}));

const stripAnsi = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, '');

function createMinimalContext(overrides: Partial<HudRenderContext> = {}): HudRenderContext {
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

function createMinimalConfig(overrides: Partial<HudConfig['elements']> = {}): HudConfig {
  return {
    ...DEFAULT_HUD_CONFIG,
    elements: {
      ...DEFAULT_HUD_CONFIG.elements,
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
      ...overrides,
    },
  };
}

describe('renderUpdateHints', () => {
  it('returns no lines when nothing is behind', () => {
    expect(
      renderUpdateHints({
        omcUpdateAvailable: null,
        omcUpdateSource: 'npm',
        claudeCodeUpdateAvailable: null,
      }),
    ).toEqual([]);
  });

  it('uses the plugin command for marketplace installs', () => {
    const [line] = renderUpdateHints({
      omcUpdateAvailable: '4.2.0',
      omcUpdateSource: 'marketplace',
      claudeCodeUpdateAvailable: null,
    }).map(stripAnsi);

    expect(line).toBe(
      '[!] omc 4.2.0 - paste: ! claude plugin marketplace update omc && claude plugin update oh-my-claudecode@omc',
    );
    expect(line.length).toBeLessThan(110);
  });

  it('uses the npm command for npm installs', () => {
    const [line] = renderUpdateHints({
      omcUpdateAvailable: '4.2.0',
      omcUpdateSource: 'npm',
      claudeCodeUpdateAvailable: null,
    }).map(stripAnsi);

    expect(line).toBe('[!] omc 4.2.0 - paste: ! npm i -g oh-my-claude-sisyphus@latest');
  });

  it('renders one line per product', () => {
    const lines = renderUpdateHints({
      omcUpdateAvailable: '4.2.0',
      omcUpdateSource: 'npm',
      claudeCodeUpdateAvailable: '2.1.240',
    }).map(stripAnsi);

    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('[!] claude 2.1.240 - paste: ! claude update');
    expect(lines[1].length).toBeLessThan(110);
  });
});

describe('resolveOmcUpdateState', () => {
  it('advertises a newer latest version when nothing was skipped', () => {
    expect(resolveOmcUpdateState('5.8.5', '5.8.6', undefined)).toEqual({
      updateAvailable: '5.8.6',
      unbuiltVersion: null,
    });
  });

  it('reports an installed-but-unbuilt version instead of advertising it as an update', () => {
    expect(resolveOmcUpdateState('5.8.5', '5.8.6', '5.8.6')).toEqual({
      updateAvailable: null,
      unbuiltVersion: '5.8.6',
    });
  });

  it('reports the unbuilt version when the update cache is unreadable', () => {
    expect(resolveOmcUpdateState('5.8.5', null, '5.8.6')).toEqual({
      updateAvailable: null,
      unbuiltVersion: '5.8.6',
    });
  });

  it('still advertises a latest version above the unbuilt one', () => {
    expect(resolveOmcUpdateState('5.8.5', '5.8.7', '5.8.6')).toEqual({
      updateAvailable: '5.8.7',
      unbuiltVersion: null,
    });
  });

  it('ignores an unbuilt version that is not newer than the running HUD or is not a version', () => {
    expect(resolveOmcUpdateState('5.8.6', '5.8.6', '5.8.6')).toEqual({
      updateAvailable: null,
      unbuiltVersion: null,
    });
    expect(resolveOmcUpdateState('5.8.5', '5.8.6', '5.8.4')).toEqual({
      updateAvailable: '5.8.6',
      unbuiltVersion: null,
    });
    expect(resolveOmcUpdateState('5.8.5', '5.8.6', '../9.9.9')).toEqual({
      updateAvailable: '5.8.6',
      unbuiltVersion: null,
    });
  });

  it('treats the stable release as an update over an unbuilt prerelease of it', () => {
    expect(resolveOmcUpdateState('5.8.5', '5.8.6', '5.8.6-beta.1')).toEqual({
      updateAvailable: '5.8.6',
      unbuiltVersion: null,
    });
  });

  it('ignores a cached latest version that is not a string', () => {
    expect(resolveOmcUpdateState('5.8.5', 5, undefined)).toEqual({
      updateAvailable: null,
      unbuiltVersion: null,
    });
  });

  it('says nothing when the running version is unknown', () => {
    expect(resolveOmcUpdateState(null, '5.8.6', '5.8.6')).toEqual({
      updateAvailable: null,
      unbuiltVersion: null,
    });
  });
});

describe('OMC unbuilt version notice', () => {
  it('replaces the update command with the installed-but-not-built notice', async () => {
    const output = stripAnsi(
      await render(
        createMinimalContext({
          omcVersion: '5.8.5',
          updateAvailable: null,
          omcUnbuiltVersion: '5.8.6',
          omcUpdateSource: 'marketplace',
        }),
        createMinimalConfig(),
      ),
    );

    expect(output).toContain('[!] omc 5.8.6 is installed but not built - HUD is running 5.8.5');
    expect(output).not.toContain('omc update');
    expect(output).not.toContain('paste:');
  });

  it('is suppressed when updateNotification is disabled', async () => {
    const output = stripAnsi(
      await render(
        createMinimalContext({ omcVersion: '5.8.5', omcUnbuiltVersion: '5.8.6' }),
        createMinimalConfig({ updateNotification: false }),
      ),
    );

    expect(output).not.toContain('not built');
  });
});

function agentState(overrides: Partial<AgentCliUpdateState> = {}): AgentCliUpdateState {
  return { used: {}, checkedAgents: [], agents: {}, tried: {}, ...overrides };
}

describe('updatesLine', () => {
  it('names each agent behind its latest version, without an update command', () => {
    expect(
      updatesLine(
        agentState({
          agents: {
            gemini: { installed: '1.2.0', latest: '1.4.0' },
            codex: { installed: '0.177.0', latest: '0.180.0' },
          },
        }),
      ),
    ).toBe('codex 0.180.0 (installed 0.177.0), gemini 1.4.0 (installed 1.2.0)');
  });

  it('returns null when nothing is behind', () => {
    expect(updatesLine(agentState())).toBeNull();
    expect(
      updatesLine(agentState({ agents: { codex: { installed: '0.180.0', latest: '0.180.0' } } })),
    ).toBeNull();
  });

  it('skips an agent whose latest version was already tried, but not a newer one', () => {
    const agents = { codex: { installed: '0.177.0', latest: '0.180.0' } };
    expect(updatesLine(agentState({ agents, tried: { codex: '0.180.0' } }))).toBeNull();
    expect(updatesLine(agentState({ agents, tried: { codex: '0.179.0' } }))).toBe(
      'codex 0.180.0 (installed 0.177.0)',
    );
  });

  it('skips entries that are not plain x.y.z versions', () => {
    expect(
      updatesLine(agentState({ agents: { antigravity: { installed: '1.0.0', latest: 'nightly-2' } } })),
    ).toBeNull();
  });
});

describe('agent CLI update switch', () => {
  it('is on only when OMC_AGENT_CLI_UPDATE_CHECK is exactly 1', () => {
    expect(isAgentCliUpdateCheckEnabled({ OMC_AGENT_CLI_UPDATE_CHECK: '1' })).toBe(true);
    expect(isAgentCliUpdateCheckEnabled({ OMC_AGENT_CLI_UPDATE_CHECK: '0' })).toBe(false);
    expect(isAgentCliUpdateCheckEnabled({})).toBe(false);
  });

  it('shows the agent line when state is given and nothing when it is null', async () => {
    const agents = { codex: { installed: '0.177.0', latest: '0.180.0' } };
    const shown = stripAnsi(
      await render(
        createMinimalContext({ agentCliUpdates: agentState({ agents }) }),
        createMinimalConfig(),
      ),
    );
    expect(shown).toContain('[!] codex 0.180.0 (installed 0.177.0) - paste: ! omc update --agents');

    const off = stripAnsi(
      await render(createMinimalContext({ agentCliUpdates: null }), createMinimalConfig()),
    );
    expect(off).not.toContain('installed 0.177.0');
    expect(off).not.toContain('omc update --agents');
  });
});

describe('Claude Code update label', () => {
  it('renders when the installed version is behind', async () => {
    const output = stripAnsi(
      await render(
        createMinimalContext({
          claudeCodeVersion: '2.1.230',
          claudeCodeUpdateAvailable: '2.1.240',
        }),
        createMinimalConfig(),
      ),
    );

    expect(output).toContain('[Claude#2.1.230] -> 2.1.240 claude update');
    expect(output).toContain('[!] claude 2.1.240 - paste: ! claude update');
  });

  it('renders nothing when up to date or unknown', async () => {
    const upToDate = stripAnsi(
      await render(
        createMinimalContext({ claudeCodeVersion: '2.1.240', claudeCodeUpdateAvailable: null }),
        createMinimalConfig(),
      ),
    );
    expect(upToDate).not.toContain('claude update');

    const unknown = stripAnsi(await render(createMinimalContext(), createMinimalConfig()));
    expect(unknown).not.toContain('[Claude');
  });

  it('is suppressed when updateNotification is disabled', async () => {
    const output = stripAnsi(
      await render(
        createMinimalContext({
          claudeCodeVersion: '2.1.230',
          claudeCodeUpdateAvailable: '2.1.240',
        }),
        createMinimalConfig({ updateNotification: false }),
      ),
    );

    expect(output).not.toContain('claude update');
  });
});
