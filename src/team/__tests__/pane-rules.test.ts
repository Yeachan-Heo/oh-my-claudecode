import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { CliAgentType } from '../model-contract.js';
import bundledPaneRules from '../pane-rules.json' with { type: 'json' };
import { BUNDLED_PANE_RULES, PATTERN_FIELDS, parsePaneRules, type PatternRule } from '../pane-rules.js';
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

  // The error of a file that is refused. A complete file is the bundled one.
  function refusal(text: string, complete = true): string {
    const result = parsePaneRules(text, { complete });
    if (result.ok) throw new Error('expected the file to be refused');
    return result.error;
  }

  // A complete file whose only busy pattern is `source`.
  function withBusyPattern(source: string, flags = ''): string {
    return JSON.stringify({ ...VALID, shared: { ...VALID.shared, busyLines: [{ source, flags }] } });
  }

  it('accepts a well-formed file', () => {
    expect(parsePaneRules(JSON.stringify(VALID), { complete: true }).ok).toBe(true);
  });

  it('accepts the bundled file as complete, and every pattern in it', () => {
    expect(parsePaneRules(JSON.stringify(bundledPaneRules), { complete: true })).toMatchObject({ ok: true, skipped: [] });
  });

  it('reports text that is not JSON', () => {
    expect(refusal('{')).toMatch(/^pane rules are not valid JSON/);
  });

  it('rejects a schema version it does not read', () => {
    expect(refusal(JSON.stringify({ ...VALID, schema_version: 2 }))).toMatch(/invalid pane rules at schema_version/);
  });

  it('names a missing shared field of a complete file', () => {
    const shared = {
      idlePromptLine: VALID.shared.idlePromptLine,
      busyLines: [],
      startupBannerLines: [],
      startupStatusLines: [],
    };
    expect(refusal(JSON.stringify({ ...VALID, shared }))).toBe(
      'invalid pane rules at shared.loadingLines: missing required field',
    );
  });

  it('refuses a complete file without its version', () => {
    const { version: _version, ...withoutVersion } = VALID;
    expect(refusal(JSON.stringify(withoutVersion))).toBe('invalid pane rules at version: missing required field');
  });

  it('accepts a user file that sets one field and has no version', () => {
    const text = JSON.stringify({ providers: { codex: { idlePromptLine: { source: '^READY>', flags: '' } } } });
    expect(parsePaneRules(text, { complete: false }).ok).toBe(true);
  });

  it('names an unknown key inside a provider', () => {
    const providers = { cursor: { busyLines: [], extra: 1 } };
    expect(refusal(JSON.stringify({ ...VALID, providers }))).toBe(
      'invalid pane rules at providers.cursor: unrecognized key "extra"',
    );
  });

  it('names a provider that is not built in, in a user file', () => {
    const providers = { mystery: {} };
    expect(refusal(JSON.stringify({ ...VALID, providers }), false)).toBe(
      'invalid pane rules at providers.mystery: not a built-in provider',
    );
  });

  it('skips a provider that is not built in, in a complete file, and keeps the rest of it', () => {
    const providers = {
      mystery: { busyLines: [{ source: 'ready', flags: '' }] },
      cursor: { busyLines: [{ source: 'ctrl\\+c', flags: 'i' }] },
    };
    const result = parsePaneRules(JSON.stringify({ ...VALID, providers }), { complete: true });
    expect(result).toMatchObject({
      ok: true,
      skipped: ['mystery'],
      rules: { version: 1, providers: { cursor: { busyLines: [{ source: 'ctrl\\+c', flags: 'i' }] } } },
    });
  });

  it('names a pattern that is not a regular expression', () => {
    expect(refusal(withBusyPattern('('))).toMatch(
      /^invalid pane rules at shared\.busyLines\.0: not a regular expression/,
    );
  });

  it.each([[''], ['i'], ['u'], ['iu'], ['ui']])('accepts the flags "%s"', (flags) => {
    expect(parsePaneRules(withBusyPattern('a', flags), { complete: true }).ok).toBe(true);
  });

  it.each([['g'], ['m'], ['s'], ['ii'], ['x']])('rejects the flags "%s", which would make the pattern stateful or unknown', (flags) => {
    expect(refusal(withBusyPattern('a', flags))).toMatch(
      /^invalid pane rules at shared\.busyLines\.0\.flags: flags must only contain i and u/,
    );
  });

  it('rejects a verified version that is not a version', () => {
    const providers = { codex: { verifiedVersion: 'v2' } };
    expect(refusal(JSON.stringify({ ...VALID, providers }))).toMatch(
      /invalid pane rules at providers\.codex\.verifiedVersion/,
    );
  });

  it('refuses a file of more than 64 KiB, unread', () => {
    const text = JSON.stringify({ ...VALID, pad: 'x'.repeat(65 * 1024) });
    expect(refusal(text, false)).toBe('the file is larger than 64 KiB');
  });

  it('refuses more than 32 patterns in one field', () => {
    const busyLines = Array.from({ length: 33 }, () => ({ source: 'a', flags: '' }));
    expect(refusal(JSON.stringify({ ...VALID, shared: { ...VALID.shared, busyLines } }))).toMatch(
      /invalid pane rules at shared\.busyLines: more than 32 patterns/,
    );
  });

  it('refuses an empty pattern', () => {
    expect(refusal(withBusyPattern(''))).toMatch(/shared\.busyLines\.0\.source: the pattern is empty/);
  });

  it('refuses a pattern of more than 400 characters', () => {
    expect(refusal(withBusyPattern('a'.repeat(401)))).toMatch(
      /shared\.busyLines\.0\.source: the pattern is longer than 400 characters/,
    );
    expect(parsePaneRules(withBusyPattern('a'.repeat(400)), { complete: true }).ok).toBe(true);
  });

  it.each([
    ['(a+)+$'],
    ['(a?)+$'],
    ['^(?:a|aa)+$'],
    ['^(?:a|aa){40}$'],
    ['(a|aa){0,1000}$'],
    ['(?:a|aa)*'],
    ['(a+){10}$'],
    ['(\\w+\\s?){10}$'],
    ['((a|a){10}){10}$'],
    ['(\\p{1,100})+$'],
  ])('refuses the repeat of a group that can run long: %s', (source) => {
    expect(refusal(withBusyPattern(source))).toMatch(/shared\.busyLines\.0\.source: a group with an alternative/);
  });

  it('refuses repeats that follow each other, which can take polynomial time', () => {
    expect(refusal(withBusyPattern('a*a*a*a*a*b'))).toMatch(
      /shared\.busyLines\.0\.source: more than two repeats that can run long follow each other/,
    );
  });

  it('reads \\p as a property escape only with the u flag', () => {
    expect(parsePaneRules(withBusyPattern('\\p{L}+', 'u'), { complete: true }).ok).toBe(true);
  });

  it('refuses an idle prompt that matches an empty line', () => {
    const shared = { ...VALID.shared, idlePromptLine: { source: '^', flags: '' } };
    expect(refusal(JSON.stringify({ ...VALID, shared }))).toMatch(
      /invalid pane rules at shared\.idlePromptLine: matches an empty line/,
    );
  });

  it.each([['^(?:a|aa){0,3}$'], ['(?:ab)+$'], ['a{0,3}b?c+'], ['(?:\\s+[A-Za-z]+){0,3}'], ['((ab)+)?c']])(
    'accepts the repeat that cannot run long: %s',
    (source) => {
      expect(parsePaneRules(withBusyPattern(source), { complete: true }).ok).toBe(true);
    },
  );

  it('refuses a backreference', () => {
    expect(refusal(withBusyPattern('(a)\\1'))).toMatch(/shared\.busyLines\.0\.source: a backreference is not allowed/);
  });

  it('refuses a lookbehind', () => {
    expect(refusal(withBusyPattern('(?<=a)b'))).toMatch(/shared\.busyLines\.0\.source: a lookbehind is not allowed/);
  });
});

// Every pattern of the bundled file, named by its place in the file.
function bundledPatterns(): { name: string; pattern: PatternRule }[] {
  const scopes = [
    { scope: 'shared', rules: BUNDLED_PANE_RULES.shared },
    ...Object.entries(BUNDLED_PANE_RULES.providers).map(([provider, rules]) => ({
      scope: `providers.${provider}`,
      rules,
    })),
  ];
  return scopes.flatMap(({ scope, rules }) =>
    PATTERN_FIELDS.flatMap((field) => {
      const value: PatternRule | PatternRule[] | undefined = rules[field];
      if (value === undefined) return [];
      const list = Array.isArray(value) ? value : [value];
      return list.map((pattern, index) => ({ name: `${scope}.${field}.${index}`, pattern }));
    }),
  );
}

describe('bundled patterns on long screen lines', () => {
  // A rule reads only the start of a screen line, so these lines are as long as a rule can see.
  const LONG_LINES = [' '.repeat(1000), 'a'.repeat(1000), '.'.repeat(1000)];

  it.each(bundledPatterns())('$name finishes each long line in under 50 ms', ({ pattern }) => {
    const regex = new RegExp(pattern.source, pattern.flags);
    for (const line of LONG_LINES) {
      const started = performance.now();
      regex.test(line);
      expect(performance.now() - started).toBeLessThan(50);
    }
  });
});
