#!/usr/bin/env node
/* global process, console */
/**
 * Payload capture for the grep-context probe (owner run, needs a logged-in Claude Code session).
 *
 * Register it as a PostToolUse hook with matcher "Bash|Grep" in a settings file used only for the probe:
 *   node scripts/grep-context-probe.mjs <output.jsonl>
 * Each call appends one line {ts, payload} with the hook payload as the host sent it. The probe then reads
 * whether tool_response.stdout (Bash) or tool_response.content (Grep) holds lines "path:number:text", and whether
 * the model runs grep without -n. It sends nothing and changes no file other than <output.jsonl>.
 */

import { appendFileSync } from 'fs';
import { readStdin } from './lib/stdin.mjs';

async function main() {
  const out = process.argv[2];
  const raw = await readStdin(3000);
  if (out) {
    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = { unparsed: raw };
    }
    appendFileSync(out, `${JSON.stringify({ ts: new Date().toISOString(), payload })}\n`);
  }
  console.log(JSON.stringify({ continue: true }));
}

main().catch(() => {
  console.log(JSON.stringify({ continue: true }));
});
