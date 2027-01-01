// Anthropic list prices bundled with the package, in USD per million tokens.
// Source: https://platform.claude.com/docs/en/about-claude/pricing, table "Model pricing", read 2026-12-26.
// Keys are API model ids without the -YYYYMMDD snapshot suffix (priceOf in usage-ledger.mjs strips it, along with
// a [1m] context suffix and a Vertex @YYYYMMDD suffix).
// cacheWrite is the 1-hour cache write price (2x base input); cacheWrite5m is the 5-minute price (1.25x base input).
// The usage ledger splits cache writes by usage.cache_creation when the transcript carries it; otherwise the whole
// write is priced at the 1-hour rate, so the sum never understates.
// Batch, fast mode, regional endpoints (10 percent premium) and the 1.1x US-only inference multiplier are not priced here.
// OMC_PRICING_FILE adds its models to this table; a model it names takes the file's flat map (model -> input, output, cacheWrite, cacheRead) instead of the entry here.
export const ANTHROPIC_PRICING = Object.freeze({
  source: 'https://platform.claude.com/docs/en/about-claude/pricing',
  readOn: '2026-12-26',
  models: Object.freeze({
    'claude-fable-5-2': { input: 8, output: 40, cacheWrite: 16, cacheWrite5m: 10, cacheRead: 0.2 },
    'claude-mythos-5-2': { input: 8, output: 40, cacheWrite: 16, cacheWrite5m: 10, cacheRead: 0.2 },
    'claude-fable-5-1': { input: 10, output: 50, cacheWrite: 20, cacheWrite5m: 12.5, cacheRead: 0.25 },
    'claude-mythos-5-1': { input: 10, output: 50, cacheWrite: 20, cacheWrite5m: 12.5, cacheRead: 0.25 },
    'claude-fable-5': { input: 10, output: 50, cacheWrite: 20, cacheWrite5m: 12.5, cacheRead: 1 },
    'claude-mythos-5': { input: 10, output: 50, cacheWrite: 20, cacheWrite5m: 12.5, cacheRead: 1 },
    'claude-opus-5-6': { input: 4, output: 20, cacheWrite: 8, cacheWrite5m: 5, cacheRead: 0.2 },
    'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 8, cacheWrite5m: 5, cacheRead: 0.2 },
    'claude-opus-5': { input: 5, output: 25, cacheWrite: 10, cacheWrite5m: 6.25, cacheRead: 0.5 },
    'claude-opus-4-8': { input: 5, output: 25, cacheWrite: 10, cacheWrite5m: 6.25, cacheRead: 0.5 },
    'claude-opus-4-7': { input: 5, output: 25, cacheWrite: 10, cacheWrite5m: 6.25, cacheRead: 0.5 },
    'claude-opus-4-6': { input: 5, output: 25, cacheWrite: 10, cacheWrite5m: 6.25, cacheRead: 0.5 },
    'claude-opus-4-5': { input: 5, output: 25, cacheWrite: 10, cacheWrite5m: 6.25, cacheRead: 0.5 },
    'claude-opus-4-1': { input: 15, output: 75, cacheWrite: 30, cacheWrite5m: 18.75, cacheRead: 1.5 },
    'claude-opus-4': { input: 15, output: 75, cacheWrite: 30, cacheWrite5m: 18.75, cacheRead: 1.5 },
    'claude-sonnet-5-6': { input: 2, output: 10, cacheWrite: 4, cacheWrite5m: 2.5, cacheRead: 0.1 },
    'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 4, cacheWrite5m: 2.5, cacheRead: 0.1 },
    'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 4, cacheWrite5m: 2.5, cacheRead: 0.2 },
    'claude-sonnet-4-6': { input: 3, output: 15, cacheWrite: 6, cacheWrite5m: 3.75, cacheRead: 0.3 },
    'claude-sonnet-4-5': { input: 3, output: 15, cacheWrite: 6, cacheWrite5m: 3.75, cacheRead: 0.3 },
    'claude-sonnet-4': { input: 3, output: 15, cacheWrite: 6, cacheWrite5m: 3.75, cacheRead: 0.3 },
    // Prompts over 100,000 tokens (input + cache reads + cache writes) use `over`.
    'claude-haiku-5-5': {
      input: 0.1,
      output: 0.5,
      cacheWrite: 0.2,
      cacheWrite5m: 0.125,
      cacheRead: 0.01,
      over: { threshold: 100000, input: 0.5, output: 2.5, cacheWrite: 1, cacheWrite5m: 0.625, cacheRead: 0.05 },
    },
    'claude-haiku-4-5': { input: 1, output: 5, cacheWrite: 2, cacheWrite5m: 1.25, cacheRead: 0.1 },
  }),
});
