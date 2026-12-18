/**
 * Probe of the request compression (OMC_REQUEST_COMPRESS). A mod module that measures on a live host whether the http.fetch
 * events of the engine reach a mod, and what their bodies hold. It changes nothing: every event goes on unchanged.
 *
 * Load it as a module of a test plugin (the way hooks/hooks.json lists ./jev-compaction.mjs), run a session with a few
 * requests, and end a turn: the report goes to the UI log. `guard: events not delivered` means the host keeps the engine's
 * requests away from mods, so request compression cannot work on that host.
 */

const MESSAGES_PATH = '/v1/messages';

/** The number of tool_result blocks in a parsed request body. */
export function toolResultCount(body) {
  let count = 0;
  for (const message of body?.messages ?? []) {
    for (const block of Array.isArray(message?.content) ? message.content : []) {
      if (block?.type === 'tool_result') count++;
    }
  }
  return count;
}

/** What one http.fetch event shows: whether the engine sent it, whether it goes to the messages endpoint, and its tool_result blocks (-1 when the body is not JSON). */
export function observe(e, next) {
  const origin = next?.origin;
  let blocks = -1;
  try {
    blocks = toolResultCount(JSON.parse(e.init.body));
  } catch {
    blocks = -1;
  }
  return {
    engine: origin?.plugin === 'engine',
    coreSeen: origin?.plugin === 'engine' && origin?.tier === 'core',
    messages: String(e?.url ?? '').includes(MESSAGES_PATH),
    blocks,
  };
}

/** The report lines for the observed events: the guard line when no request of the engine came, else what the requests showed. */
export function reportLines(observed) {
  const engine = observed.filter((item) => item.engine && item.messages);
  if (engine.length === 0) return ['guard: events not delivered'];
  const last = engine[engine.length - 1];
  return [
    `core origin seen: ${engine.some((item) => item.coreSeen)}`,
    `engine requests to the messages endpoint: ${engine.length}`,
    `tool_result blocks in the last request: ${last.blocks}`,
  ];
}

/** Subscribes the probe: observes every http.fetch and passes it on unchanged; at the end of each turn it writes the report to the UI log. */
export function register(on) {
  const observed = [];
  on('http.fetch', async ($, e, next) => {
    observed.push(observe(e, next));
    return next(e);
  });
  on('turn.complete', async ($, e, next) => {
    const result = await next(e);
    for (const line of reportLines(observed)) $.ui.log(line);
    return result;
  });
}
