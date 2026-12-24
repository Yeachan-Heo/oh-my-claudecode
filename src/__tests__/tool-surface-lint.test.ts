/**
 * Lint and byte budget of the text a model reads from the tool surface: tool descriptions, schema field descriptions,
 * server instructions and hook texts. The surface is read through buildListToolsResponse, the function the ListTools
 * handler calls, so the lint sees the same descriptions the host sees.
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildAllTools, buildListToolsResponse, type ToolDef } from '../mcp/tool-registry.js';
import { optInInstructions } from '../tools/opt-in-tools.js';
import { lintPromptText, type PromptLintRule } from '../lib/prompt-lint.js';
import { OPT_IN_GROUPS } from '../../scripts/lib/tool-groups.mjs';
import { needReminder, NEED_START_HINT } from '../../scripts/lib/subagent-need.mjs';

/** Byte budget of the ListTools entries of the default surface (no opt-in group enabled): 31172 B measured, plus 10 percent. */
const SURFACE_BUDGET_BYTES = 34290;

const ALL_GROUPS = OPT_IN_GROUPS.join(',');

/** The environment the surface is linted with: every opt-in group the server can enable. */
const LINT_ENV = { OMC_ENABLE_TOOLS: ALL_GROUPS, OMC_DESKTOP: '1', OMC_MEETINGS: '1' };

/**
 * Existing texts the lint flags. Their wording is changed by a separate draft; no other exception is allowed.
 */
const KNOWN_FLAGGED: Array<{ target: string; rule: PromptLintRule }> = [
  { target: 'ast_grep_replace', rule: 'caps' },
];

/** Hook texts (refusals and hints) are exported constants listed here; each one is linted as a hook text. */
const HOOK_TEXTS: string[] = [
  NEED_START_HINT,
  needReminder({ agentId: 'a1', question: 'Which DB?', options: ['Postgres', 'SQLite'] }),
];

interface SurfaceViolation {
  target: string;
  rule: PromptLintRule;
  detail: string;
}

/** Lints the descriptions of the tools, of their schema fields and of the instructions; returns the unknown violations. */
function surfaceViolations(tools: ToolDef[], instructions?: string): SurfaceViolation[] {
  const found: SurfaceViolation[] = [];
  const check = (target: string, text: string): void => {
    for (const result of lintPromptText(text)) {
      if (!result.ok) found.push({ target, rule: result.rule, detail: result.detail ?? '' });
    }
  };
  for (const entry of buildListToolsResponse('', tools).tools) {
    check(entry.name, entry.description);
    for (const [field, property] of Object.entries(entry.inputSchema.properties)) {
      const description = (property as { description?: unknown }).description;
      if (typeof description === 'string') check(`schema:${entry.name}.${field}`, description);
    }
  }
  if (instructions !== undefined) check('instructions', instructions);
  return found.filter(
    (violation) => !KNOWN_FLAGGED.some((known) => known.target === violation.target && known.rule === violation.rule),
  );
}

/** Bytes of the JSON ListTools entries of a tool list. */
function surfaceBytes(tools: ToolDef[]): number {
  return Buffer.byteLength(JSON.stringify(buildListToolsResponse('', tools).tools));
}

/** The budget error for a tool list, or undefined when it fits. */
function surfaceBudgetError(tools: ToolDef[]): string | undefined {
  const bytes = surfaceBytes(tools);
  return bytes > SURFACE_BUDGET_BYTES
    ? `default tool surface is ${bytes} B, over the ${SURFACE_BUDGET_BYTES} B budget`
    : undefined;
}

function fakeTool(description: string, schema: z.ZodRawShape = {}): ToolDef {
  return {
    name: 'fake_tool',
    description,
    schema,
    handler: async () => ({ content: [{ type: 'text', text: '' }] }),
  };
}

describe('tool surface lint', () => {
  it('finds no flagged text in tool descriptions, schema fields and instructions with every group enabled', () => {
    const env = LINT_ENV;
    const tools = buildAllTools(env);
    expect(surfaceViolations(tools, optInInstructions(tools))).toEqual([]);
  });

  it('lints the desktop tools too', () => {
    const names = buildAllTools(LINT_ENV).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['desktop_observe', 'desktop_act']));
  });

  it('names the tool and the rules it breaks, for the description and for a schema field', () => {
    const tool = fakeTool('IMPORTANT NEVER USE THIS MAYBE', { field: z.string().describe('You MUST pass this') });
    expect(surfaceViolations([tool])).toEqual([
      { target: 'fake_tool', rule: 'caps', detail: 'IMPORTANT, NEVER' },
      { target: 'fake_tool', rule: 'doubt', detail: 'MAYBE' },
      { target: 'schema:fake_tool.field', rule: 'caps', detail: 'MUST' },
    ]);
  });

  it('lists the real hook texts: the NEED hint and a rendered NEED reminder', () => {
    const reminder = needReminder({ agentId: 'a1', question: 'Which DB?', options: ['Postgres', 'SQLite'] });
    expect(HOOK_TEXTS).toEqual(expect.arrayContaining([NEED_START_HINT, reminder]));
  });

  it('flags a directive word and an oversize text when they are linted as hook texts', () => {
    const flagged = lintPromptText('IMPORTANT NEVER stop', { hook: true }).filter((result) => !result.ok).map((result) => result.rule);
    expect(flagged).toEqual(['caps']);
    const long = lintPromptText('a'.repeat(600), { hook: true }).filter((result) => !result.ok).map((result) => result.rule);
    expect(long).toEqual(['length']);
  });

  it('lints each listed hook text as a hook text', () => {
    for (const text of HOOK_TEXTS) {
      expect(lintPromptText(text, { hook: true }).filter((result) => !result.ok), text).toEqual([]);
    }
  });
});

describe('default tool surface budget', () => {
  it('keeps the default ListTools entries within the budget', () => {
    expect(surfaceBudgetError(buildAllTools({}))).toBeUndefined();
  });

  it('reports the measured size and the limit when a 20 000 B description is added', () => {
    const error = surfaceBudgetError([...buildAllTools({}), fakeTool('a'.repeat(20_000))]);
    expect(error).toMatch(/^default tool surface is \d{5} B, over the \d+ B budget$/);
    expect(error).toContain(`over the ${SURFACE_BUDGET_BYTES} B budget`);
  });
});
