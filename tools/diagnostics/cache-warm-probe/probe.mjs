/**
 * Probe of the keep-warm of the prompt cache (OMC_CACHE_WARM). One-off measuring mod, loaded with --plugin-dir in a session of the owner
 * with a HOME set to a temporary directory. It answers two questions:
 *   1. Does a fork of the session read the prompt cache of the conversation? The fork is asked 270 s after the first turn that ends
 *      in the probe's window; viable when it reads at least 90 % of the context.
 *   2. Does the first real turn of the main loop after that read the cache? It is logged from the usage of its first request (turn.step).
 * The fork's usage fields are not verified against the host yet: the probe is the check. Every line goes to the host log as JSON.
 * The idea comes from opencode (MIT): services/site/src/docs/content/br/warming.mdx.
 */

// The warm request: short, no tools, so that its answer costs next to nothing.
const PROMPT = 'Reply OK. No tools.';
// The share of the context a fork has to read from the cache to count as warm.
const VIABLE_SHARE = 0.9;
// The pause after the first turn before the fork, in ms.
const PROBE_DELAY_MS = 270000;

/** The verdict of one fork: its cache read against the context it was asked in, rounded to three decimals. */
export function verdict({ contextTokens, cacheRead }) {
  if (!(contextTokens > 0)) return { viable: false, ratio: 0 };
  const ratio = Math.round((cacheRead / contextTokens) * 1000) / 1000;
  return { viable: ratio >= VIABLE_SHARE, ratio };
}

/** Asks a fork for the warm answer and returns its cache fields with the verdict. */
export async function forkProbe($) {
  const contextTokens = (await $.session.usage())?.context?.tokens;
  const reply = await $.model.fork({ prompt: PROMPT });
  const usage = reply?.usage ?? {};
  const forkRead = usage.cache_read_input_tokens ?? 0;
  return { contextTokens, forkRead, forkWrite: usage.cache_creation_input_tokens ?? 0, ...verdict({ contextTokens, cacheRead: forkRead }) };
}

/** Registers the probe: the first turn of the main loop arms the fork, and the first main-loop request after the fork logs its cache read. */
export function register(on) {
  let phase = 'idle';
  const log = ($, record) => $.ui.log(JSON.stringify({ probe: 'cache-warm', ...record }));
  on('turn.complete', async ($, e, next) => {
    const out = await next(e);
    if (e.agentId === undefined && phase === 'idle') {
      phase = 'waiting';
      $.clock.after(PROBE_DELAY_MS, () => {
        forkProbe($).then(
          (record) => { log($, { step: 'fork', ...record }); phase = 'forked'; },
          (error) => { log($, { step: 'fork', error: String(error?.message ?? error) }); phase = 'done'; },
        );
      });
    }
    return out;
  });
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e);
    if (e.agentId === undefined && phase === 'forked') {
      phase = 'done';
      log($, { step: 'turn', usage: result?.usage ?? null });
    }
    return result;
  });
}
