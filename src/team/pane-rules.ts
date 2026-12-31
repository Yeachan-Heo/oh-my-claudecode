import { z } from 'zod';
import bundledPaneRules from './pane-rules.json' with { type: 'json' };
import { isBuiltinAgentType, type BuiltinAgentType } from './providers.js';

// The pane patterns live in pane-rules.json so a changed screen string is a data edit, not a code change.
// Each regular expression is stored as its `source` and `flags`, exactly as RegExp reports them.
//
// `startupStatusLines` read a status line that starts with the startup word, inside an optional box border. Behind a
// spinner (a braille frame or one of Claude's spinner glyphs) it may be any length, since it names what loads or
// connects. Without a spinner the line is short, not counting the padding and border of a box. Gemini's own status
// lines are read in their exact form, with or without its spinner, since they can grow long: "Resuming session..."
// alone or opening its MCP progress, and "Connecting to MCP servers... (n/m)" alone or with the servers it waits for.

const PatternSchema = z
  .object({
    source: z.string(),
    flags: z.string().regex(/^[imsu]*$/, 'flags must only contain i, m, s or u'),
  })
  .strict()
  .superRefine((pattern, ctx) => {
    try {
      compilePattern(pattern);
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `not a regular expression: ${(error as SyntaxError).message}`,
      });
    }
  });

const PatternListSchema = z.array(PatternSchema);

const ProviderRulesSchema = z
  .object({
    idlePromptLine: PatternSchema.optional(),
    busyLines: PatternListSchema.optional(),
    startupBannerLines: PatternListSchema.optional(),
    loadingLines: PatternListSchema.optional(),
    startupStatusLines: PatternListSchema.optional(),
    verifiedVersion: z.string().regex(/^\d+(\.\d+)+$/, 'verifiedVersion must look like 2.1.325').optional(),
  })
  .strict();

const PaneRulesSchema = z
  .object({
    schema_version: z.literal(1),
    version: z.number().int().positive(),
    shared: z
      .object({
        idlePromptLine: PatternSchema,
        busyLines: PatternListSchema,
        startupBannerLines: PatternListSchema,
        loadingLines: PatternListSchema,
        startupStatusLines: PatternListSchema,
      })
      .strict(),
    // A provider present here replaces each field it names; a field it leaves out is the shared one.
    providers: z.record(z.string(), ProviderRulesSchema).superRefine((providers, ctx) => {
      for (const name of Object.keys(providers)) {
        if (!isBuiltinAgentType(name)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: 'not a built-in provider' });
        }
      }
    }),
  })
  .strict();

export type PaneRules = z.infer<typeof PaneRulesSchema>;

export interface CompiledPaneFields {
  readonly idlePromptLine: RegExp;
  readonly busyLines: readonly RegExp[];
  readonly startupBannerLines: readonly RegExp[];
  readonly loadingLines: readonly RegExp[];
  readonly startupStatusLines: readonly RegExp[];
  /** Provider version whose recorded frames are in the pane-frame corpus. */
  readonly verifiedVersion: string | null;
}

export interface CompiledPaneRules {
  readonly shared: CompiledPaneFields;
  /** Only the built-in providers that have rules of their own. */
  readonly providers: Partial<Record<BuiltinAgentType, CompiledPaneFields>>;
}

function validatePaneRules(value: unknown): PaneRules {
  const parsed = PaneRulesSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`invalid pane rules at ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  return parsed.data;
}

export function parsePaneRules(text: string): PaneRules {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`pane rules are not valid JSON: ${(error as SyntaxError).message}`);
  }
  return validatePaneRules(value);
}

export const BUNDLED_PANE_RULES: PaneRules = validatePaneRules(bundledPaneRules);

function compilePattern(pattern: z.infer<typeof PatternSchema>): RegExp {
  return new RegExp(pattern.source, pattern.flags);
}

function compilePatterns(patterns: z.infer<typeof PatternListSchema>): RegExp[] {
  return patterns.map(compilePattern);
}

export function compilePaneRules(rules: PaneRules): CompiledPaneRules {
  const shared: CompiledPaneFields = {
    idlePromptLine: compilePattern(rules.shared.idlePromptLine),
    busyLines: compilePatterns(rules.shared.busyLines),
    startupBannerLines: compilePatterns(rules.shared.startupBannerLines),
    loadingLines: compilePatterns(rules.shared.loadingLines),
    startupStatusLines: compilePatterns(rules.shared.startupStatusLines),
    verifiedVersion: null,
  };
  const providers: Partial<Record<BuiltinAgentType, CompiledPaneFields>> = {};
  for (const [name, entry] of Object.entries(rules.providers)) {
    if (!isBuiltinAgentType(name)) throw new Error(`pane rules name an unknown provider: ${name}`);
    providers[name] = {
      idlePromptLine: entry.idlePromptLine ? compilePattern(entry.idlePromptLine) : shared.idlePromptLine,
      busyLines: entry.busyLines ? compilePatterns(entry.busyLines) : shared.busyLines,
      startupBannerLines: entry.startupBannerLines
        ? compilePatterns(entry.startupBannerLines)
        : shared.startupBannerLines,
      loadingLines: entry.loadingLines ? compilePatterns(entry.loadingLines) : shared.loadingLines,
      startupStatusLines: entry.startupStatusLines
        ? compilePatterns(entry.startupStatusLines)
        : shared.startupStatusLines,
      verifiedVersion: entry.verifiedVersion ?? null,
    };
  }
  return { shared, providers };
}
