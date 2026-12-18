/**
 * Probe for the checkpoint and rewind collapse (owner run, not part of the test suite).
 *
 * The question: does the host take a `{ messages }` answer to session.compact for a plugin request, keep the shortened
 * history for the next turn, and keep it after `--resume`? The answer chooses the collapse in scripts/lib/checkpoint-rewind.mjs:
 * when the host rejects it, rewind answers with its report and the next ordinary compaction collapses the exploration.
 *
 * Run it as a mod in a sandbox: HOME set to an empty temp directory (never the real ~/.claude or ~/.omc), and
 * OMC_CHECKPOINT_PROBE_OUT set to the file the log goes to. In the session: three Read calls, then the rewind call,
 * then the turn ends (the compaction is asked for there), then `/resume` the same session and ask for the number of rows.
 * The log holds one line per step; `session.start` after `--resume` reports the rows the host kept.
 */

const log = [];

async function note($, line) {
  log.push(line);
  const path = await $.env.get('OMC_CHECKPOINT_PROBE_OUT');
  if (path) await $.fs.write(path, `${log.join('\n')}\n`);
}

let armed = false;

// Drops the Read calls and their results: the exploration the probe collapses.
function withoutReads(messages) {
  const ids = new Set(messages.flatMap((m) => (m.role === 'assistant' ? (m.toolUses ?? []) : []).filter((u) => u.tool === 'Read').map((u) => u.tool_use_id)));
  return messages.filter((m) => {
    if (m.role === 'assistant') return !((m.toolUses ?? []).length > 0 && m.toolUses.every((u) => ids.has(u.tool_use_id)));
    return !(m.toolResults ?? []).some((r) => ids.has(r.tool_use_id));
  });
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    await note($, `session.start: ${(await $.session.messages()).length} rows`);
    return next(e);
  });
  on('tool.call', { tool: 'mcp__oh-my-claudecode__rewind' }, async ($, e) => {
    armed = true;
    await note($, 'rewind call: answered by the probe');
    return { content: [{ type: 'text', text: 'probe: rewind accepted' }] };
  });
  on('turn.complete', async ($, e, next) => {
    const result = await next(e);
    if (armed && e.agentId === undefined) {
      await note($, 'turn.complete: session.compact()');
      try {
        const done = await $.session.compact();
        await note($, `session.compact answer: ${JSON.stringify(done ?? null).slice(0, 200)}`);
      } catch (error) {
        await note($, `session.compact error: ${String(error?.message ?? error).slice(0, 200)}`);
      }
    }
    return result;
  });
  on('session.compact', async ($, e, next) => {
    if (!armed || e.trigger !== 'plugin' || e.agentId !== undefined) return next(e);
    armed = false;
    const messages = withoutReads(e.messages);
    await note($, `session.compact: ${e.messages.length} rows -> ${messages.length} rows`);
    return { messages };
  });
}
