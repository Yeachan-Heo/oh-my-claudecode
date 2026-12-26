// Anthropic list prices bundled with the package, in USD per million tokens.
// Source: https://platform.claude.com/docs/en/about-claude/pricing, table "Model pricing", read 2026-12-26.
// Keys are API model ids without the -YYYYMMDD snapshot suffix (priceOf in usage-ledger.mjs strips it).
// cacheWrite is the 1-hour cache write price: the usage ledger does not split 5-minute and 1-hour writes,
// so the sum never understates. Batch, fast mode and the 1.1x US-only inference multiplier are not priced here.
// OMC_PRICING_FILE replaces this table with its own flat map (model -> input, output, cacheWrite, cacheRead).
export const ANTHROPIC_PRICING = Object.freeze({
  source: 'https://platform.claude.com/docs/en/about-claude/pricing',
  readOn: '2026-12-26',
  models: Object.freeze({
    'claude-fable-5-2': { input: 8, output: 40, cacheWrite: 16, cacheRead: 0.2 },
    'claude-mythos-5-2': { input: 8, output: 40, cacheWrite: 16, cacheRead: 0.2 },
    'claude-fable-5-1': { input: 10, output: 50, cacheWrite: 20, cacheRead: 0.25 },
    'claude-mythos-5-1': { input: 10, output: 50, cacheWrite: 20, cacheRead: 0.25 },
    'claude-fable-5': { input: 10, output: 50, cacheWrite: 20, cacheRead: 1 },
    'claude-mythos-5': { input: 10, output: 50, cacheWrite: 20, cacheRead: 1 },
    'claude-opus-5-6': { input: 4, output: 20, cacheWrite: 8, cacheRead: 0.2 },
    'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 8, cacheRead: 0.2 },
    'claude-opus-5': { input: 5, output: 25, cacheWrite: 10, cacheRead: 0.5 },
    'claude-opus-4-8': { input: 5, output: 25, cacheWrite: 10, cacheRead: 0.5 },
    'claude-opus-4-7': { input: 5, output: 25, cacheWrite: 10, cacheRead: 0.5 },
    'claude-opus-4-6': { input: 5, output: 25, cacheWrite: 10, cacheRead: 0.5 },
    'claude-opus-4-5': { input: 5, output: 25, cacheWrite: 10, cacheRead: 0.5 },
    'claude-opus-4-1': { input: 15, output: 75, cacheWrite: 30, cacheRead: 1.5 },
    'claude-opus-4': { input: 15, output: 75, cacheWrite: 30, cacheRead: 1.5 },
    'claude-sonnet-5-6': { input: 2, output: 10, cacheWrite: 4, cacheRead: 0.1 },
    'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 4, cacheRead: 0.1 },
    'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 4, cacheRead: 0.2 },
    'claude-sonnet-4-6': { input: 3, output: 15, cacheWrite: 6, cacheRead: 0.3 },
    'claude-sonnet-4-5': { input: 3, output: 15, cacheWrite: 6, cacheRead: 0.3 },
    'claude-sonnet-4': { input: 3, output: 15, cacheWrite: 6, cacheRead: 0.3 },
    // Prompts over 100,000 tokens (input + cache reads + cache writes) use `over`.
    'claude-haiku-5-5': {
      input: 0.1,
      output: 0.5,
      cacheWrite: 0.2,
      cacheRead: 0.01,
      over: { threshold: 100000, input: 0.5, output: 2.5, cacheWrite: 1, cacheRead: 0.05 },
    },
    'claude-haiku-4-5': { input: 1, output: 5, cacheWrite: 2, cacheRead: 0.1 },
  }),
});
