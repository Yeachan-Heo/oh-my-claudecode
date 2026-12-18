/**
 * Probe S1 of the step summary (OMC_JEV_COMPACT_STEP_SUMMARY): does `$.model.complete` answer inside the `session.compact` handler, and how long does the
 * whole compaction take? It is a mod for a live host, not part of the product: nothing registers it. Run it only with HOME set to a temporary directory.
 * It writes `omc-probe-s1.json` into HOME: the trigger, whether the model answered, the time of the request and of the whole compaction, and the name of
 * an error. The prompt, the answer and any credential stay out of the file.
 */

export function register(on) {
  on('session.compact', async ($, e, next) => {
    const started = Date.now();
    const home = await $.env.get('HOME');
    const record = { trigger: e?.trigger ?? null, answered: null, model_ms: null, compact_ms: null, error: null };
    try {
      const requested = Date.now();
      const answer = await $.model.complete({ model: 'haiku', system: 'Reply with one word.', prompt: 'Reply ok.', maxTokens: 5, timeoutMs: 30000 });
      record.model_ms = Date.now() - requested;
      record.answered = Boolean(answer?.isAnswered);
    } catch (error) {
      record.error = String(error?.name ?? 'error');
    }
    const result = await next(e);
    record.compact_ms = Date.now() - started;
    if (home) await $.fs.write(`${home}/omc-probe-s1.json`, `${JSON.stringify(record)}\n`);
    return result;
  });
}
