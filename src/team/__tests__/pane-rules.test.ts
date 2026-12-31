import { describe, expect, it } from 'vitest';
import type { CliAgentType } from '../model-contract.js';
import { parsePaneRules } from '../pane-rules.js';
import {
  PANE_PATTERNS,
  paneHasActiveTask,
  paneHasStartupBanner,
  type ProviderPanePatterns,
} from '../pane-readiness.js';
import { BUILTIN_AGENT_TYPES, type BuiltinAgentType } from '../providers.js';

interface Pattern {
  readonly source: string;
  readonly flags: string;
}

interface PatternTable {
  readonly idlePromptLine: Pattern;
  readonly busyLines: readonly Pattern[];
  readonly startupBannerLines: readonly Pattern[];
  readonly loadingLines: readonly Pattern[];
  readonly startupStatusLines: readonly Pattern[];
}

// The patterns pane-readiness.ts held in code before they moved to pane-rules.json, as RegExp.source and RegExp.flags.
const SHARED: PatternTable = {
  idlePromptLine: { source: String.raw`^\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?[›>❯]\s*`, flags: 'u' },
  busyLines: [
    { source: 'esc to interrupt', flags: 'i' },
    { source: String.raw`\bbackground terminal running\b`, flags: 'i' },
    {
      source: String.raw`^[·✻✢✳✶✽✺✹✸✷*]\s+[A-Za-z][A-Za-z0-9''-]*(?:\s+[A-Za-z][A-Za-z0-9''-]*){0,3}(?:…|\.{3})(?:\s*\(.*\))?$`,
      flags: 'u',
    },
  ],
  startupBannerLines: [
    { source: String.raw`bypass\s+permissions\s+on`, flags: 'i' },
    { source: String.raw`shift\+tab\s+to\s+cycle`, flags: 'i' },
    { source: String.raw`^⏵⏵\s+`, flags: '' },
  ],
  loadingLines: [
    { source: String.raw`\b(loading|initializing|starting up)\b`, flags: 'i' },
    { source: String.raw`\bconnecting\s+to\b`, flags: 'i' },
  ],
  startupStatusLines: [
    {
      source: String.raw`^(?:[│┃║▌▐▏▕╎┆┊]\s*)?[\u2800-\u28FF·✻✢✳✶✽✺✹✸✷]\s*(?:model:\s*)?(?:loading|initializing|starting up|connecting\s+to)\b`,
      flags: 'iu',
    },
    {
      source: String.raw`^(?:[│┃║▌▐▏▕╎┆┊]\s*)?(?:model:\s*)?(?:loading|initializing|starting up|connecting\s+to)\b.{0,40}?\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?$`,
      flags: 'iu',
    },
    {
      source: String.raw`^(?:[│┃║▌▐▏▕╎┆┊]\s*)?(?:[\u2800-\u28FF]\s*)?(?:Resuming session\.\.\.(?: \(|\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?$)|Connecting to MCP servers\.\.\. \(\d+\/\d+\)(?: - Waiting for: .+)?\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?$)`,
      flags: 'u',
    },
  ],
};

// Cursor's prompt also takes →, and its busy markers add "ctrl+c to stop" to the three shared ones.
const CURSOR: PatternTable = {
  ...SHARED,
  idlePromptLine: { source: String.raw`^\s*(?:[│┃║▌▐▏▕╎┆┊]\s*)?[›>❯→]\s*`, flags: 'u' },
  busyLines: [
    { source: String.raw`ctrl\+c\s+to\s+stop`, flags: 'i' },
    { source: 'esc to interrupt', flags: 'i' },
    { source: String.raw`\bbackground terminal running\b`, flags: 'i' },
    {
      source: String.raw`^[·✻✢✳✶✽✺✹✸✷*]\s+[A-Za-z][A-Za-z0-9''-]*(?:\s+[A-Za-z][A-Za-z0-9''-]*){0,3}(?:…|\.{3})(?:\s*\(.*\))?$`,
      flags: 'u',
    },
  ],
};

const EXPECTED: Record<BuiltinAgentType, PatternTable> = {
  claude: SHARED,
  codex: SHARED,
  gemini: SHARED,
  cursor: CURSOR,
  grok: SHARED,
  antigravity: SHARED,
  opencode: SHARED,
  blackbox: SHARED,
  openhands: SHARED,
};

function tableOf(patterns: ProviderPanePatterns): PatternTable {
  const pick = (pattern: RegExp): Pattern => ({ source: pattern.source, flags: pattern.flags });
  return {
    idlePromptLine: pick(patterns.idlePromptLine),
    busyLines: patterns.busyLines.map(pick),
    startupBannerLines: patterns.startupBannerLines.map(pick),
    loadingLines: patterns.loadingLines.map(pick),
    startupStatusLines: patterns.startupStatusLines.map(pick),
  };
}

describe('PANE_PATTERNS loaded from pane-rules.json', () => {
  it.each([...BUILTIN_AGENT_TYPES])('%s has the source and flags it had in pane-readiness.ts', (provider) => {
    expect(tableOf(PANE_PATTERNS[provider])).toEqual(EXPECTED[provider]);
  });
});

describe('a provider name outside the table', () => {
  // Team state is read back with casts such as `worker.provider as CliAgentType`.
  const stored = (name: string) => name as CliAgentType;

  it('gets the shared patterns, not the cursor or any other provider rules', () => {
    const custom = stored('my-provider');
    expect(paneHasActiveTask('esc to interrupt', custom)).toBe(true);
    expect(paneHasActiveTask('Press ctrl+c to stop', custom)).toBe(false);
    expect(paneHasActiveTask('Press ctrl+c to stop', 'cursor')).toBe(true);
    expect(paneHasStartupBanner('bypass permissions on', custom)).toBe(true);
  });
});

describe('parsePaneRules', () => {
  const VALID = {
    schema_version: 1,
    version: 1,
    shared: {
      idlePromptLine: { source: '^>', flags: '' },
      busyLines: [],
      startupBannerLines: [],
      loadingLines: [],
      startupStatusLines: [],
    },
    providers: { cursor: { busyLines: [{ source: 'ctrl\\+c', flags: 'i' }] } },
  };

  it('accepts a well-formed file', () => {
    expect(() => parsePaneRules(JSON.stringify(VALID))).not.toThrow();
  });

  it('reports text that is not JSON', () => {
    expect(() => parsePaneRules('{')).toThrow(/^pane rules are not valid JSON/);
  });

  it('rejects a schema version it does not read', () => {
    expect(() => parsePaneRules(JSON.stringify({ ...VALID, schema_version: 2 }))).toThrow(
      /invalid pane rules at schema_version/,
    );
  });

  it('names a missing shared field', () => {
    const shared = {
      idlePromptLine: VALID.shared.idlePromptLine,
      busyLines: [],
      startupBannerLines: [],
      startupStatusLines: [],
    };
    expect(() => parsePaneRules(JSON.stringify({ ...VALID, shared }))).toThrow(
      /invalid pane rules at shared\.loadingLines: missing required field/,
    );
  });

  it('names an unknown key inside a provider', () => {
    const providers = { cursor: { busyLines: [], extra: 1 } };
    expect(() => parsePaneRules(JSON.stringify({ ...VALID, providers }))).toThrow(
      /invalid pane rules at providers\.cursor: unrecognized key "extra"/,
    );
  });

  it('names a provider that is not built in', () => {
    const providers = { mystery: {} };
    expect(() => parsePaneRules(JSON.stringify({ ...VALID, providers }))).toThrow(
      /invalid pane rules at providers\.mystery: not a built-in provider/,
    );
  });

  it('names a pattern that is not a regular expression', () => {
    const shared = { ...VALID.shared, busyLines: [{ source: '(', flags: '' }] };
    expect(() => parsePaneRules(JSON.stringify({ ...VALID, shared }))).toThrow(
      /invalid pane rules at shared\.busyLines\.0: not a regular expression/,
    );
  });

  it('rejects flags that would make the pattern stateful', () => {
    const shared = { ...VALID.shared, busyLines: [{ source: 'a', flags: 'g' }] };
    expect(() => parsePaneRules(JSON.stringify({ ...VALID, shared }))).toThrow(
      /invalid pane rules at shared\.busyLines\.0\.flags: flags must only contain/,
    );
  });

  it('rejects a verified version that is not a version', () => {
    const providers = { codex: { verifiedVersion: 'v2' } };
    expect(() => parsePaneRules(JSON.stringify({ ...VALID, providers }))).toThrow(
      /invalid pane rules at providers\.codex\.verifiedVersion/,
    );
  });
});
