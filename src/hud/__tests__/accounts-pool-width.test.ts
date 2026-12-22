import { describe, expect, it } from 'vitest';
import { render } from '../render.js';
import type { AccountPoolView } from '../accounts-pool.js';
import { DEFAULT_HUD_CONFIG, type HudConfig, type HudRenderContext } from '../types.js';

// A terminal 80 columns wide, configured as src/hud/index.ts does it (maxWidth from the terminal, wrap mode), with the default layout: the account
// pool shares the main line with [OMC] and the model. The renderer wraps that line at its dim separator and truncates a segment that does not fit,
// so the test goes through render() with the default layout, not only through the truncation.
const WIDTH = 80;
const SESSION = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f';
const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

function createContext(accountPool: AccountPoolView): HudRenderContext {
  return {
    contextPercent: 0,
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
    thinkingState: { active: false },
    sessionHealth: null,
    lastRequestTokenUsage: { inputTokens: 0, outputTokens: 0 },
    sessionTotalTokens: null,
    omcVersion: null,
    updateAvailable: null,
    toolCallCount: 0,
    agentCallCount: 0,
    skillCallCount: 0,
    promptTime: null,
    apiKeySource: null,
    profileName: null,
    sessionSummary: null,
    accountPool,
  };
}

function createConfig(): HudConfig {
  return {
    ...DEFAULT_HUD_CONFIG,
    maxWidth: WIDTH,
    wrapMode: 'wrap',
    elements: {
      ...DEFAULT_HUD_CONFIG.elements,
      accountPool: true,
      maxOutputLines: 10,
    },
    contextLimitWarning: { ...DEFAULT_HUD_CONFIG.contextLimitWarning, threshold: 101 },
  };
}

async function renderedLines(accountPool: AccountPoolView): Promise<string[]> {
  const output = await render(createContext(accountPool), createConfig());
  return output.split('\n').map((line) => line.replace(ANSI_REGEX, ''));
}

describe('account pool line at 80 columns through the HUD renderer, default layout', () => {
  const notice = {
    session: SESSION,
    account: 'anthropic-work-main',
    next: 'anthropic-personal',
    command: `OMC_PROVIDER_PROFILE='acme' '/usr/bin/node' '/opt/omc/scripts/provider/provider-accounts-launch.cjs' --resume-on anthropic-personal --session ${SESSION}`,
  };

  it('keeps the free account and the command file whole, on lines of at most 80 columns', async () => {
    const lines = await renderedLines({ accountId: 'anthropic-work-main', mode: 'auto', benched: null, lastChange: null, notice, gatewayDown: false });
    const text = lines.join('\n');
    expect(lines.every((line) => line.length <= WIDTH)).toBe(true);
    expect(text).not.toContain('...');
    expect(text).toContain('[OMC');
    expect(text).toMatch(/sonnet/i);
    expect(text).toContain('limit on anthropic-work-main, free account: anthropic-personal');
    expect(text).toContain(`full command: notices/${SESSION}.txt`);
  });

  it('names no command file when the notice carries no command', async () => {
    const lines = await renderedLines({ accountId: 'anthropic-work-main', mode: 'auto', benched: null, lastChange: null, notice: { ...notice, next: null, command: null }, gatewayDown: false });
    const text = lines.join('\n');
    expect(text).not.toContain('full command');
    expect(text).toContain('limit on anthropic-work-main, no free account');
  });
});
