#!/usr/bin/env node
/**
 * Hook entry for the StopFailure and Interrupt events (hooks/hooks.json). It records the
 * error row (StopFailure) or the interrupt row (Interrupt) of the channel stream, so the reply
 * daemon can remove the progress draft or keep it. Writes nothing to stdout;
 * with OMC_CHANNEL_STREAM unset it writes nothing at all.
 */
import { readStdin } from './lib/stdin.mjs';

async function main() {
  try {
    const input = await readStdin();
    if (!process.env.OMC_CHANNEL_STREAM || !input.trim()) return;
    const data = JSON.parse(input);
    if (!data || typeof data !== 'object') return;
    const { recordChannelStreamRow } = await import('./lib/progress-draft.mjs');
    recordChannelStreamRow(data.hook_event_name, data, data.cwd || process.cwd());
  } catch {
    // A hook never breaks the session: a bad payload or an unwritable state dir records nothing.
  }
}

await main();
