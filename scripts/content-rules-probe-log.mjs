#!/usr/bin/env node
/**
 * Probe logger for the exit-code check of content rules (docs/content-rules-when-probe.md). Register it as a PostToolUse
 * and as a PostToolUseFailure hook, with the log file as its only argument. It appends one JSON line per call: the event,
 * the tool, the shape of the tool result and whether the result text carries `Exit code N`. The text itself is never written.
 */

import { Buffer } from 'node:buffer';
import { appendFileSync } from 'node:fs';
import process from 'node:process';

const logFile = process.argv[2];

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function shapeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function main(input) {
  let data;
  try {
    data = JSON.parse(input);
  } catch {
    data = {};
  }
  const response = data.tool_response;
  const text = typeof response === 'string' ? response : JSON.stringify(response ?? null) ?? '';
  const row = {
    ts: new Date().toISOString(),
    event: data.hook_event_name ?? null,
    tool: data.tool_name ?? null,
    response_shape: shapeOf(response),
    response_keys: response && typeof response === 'object' && !Array.isArray(response) ? Object.keys(response).sort() : [],
    exit_code_text: /Exit code \d+/.test(text),
    error_exit_code_text: typeof data.error === 'string' && /Exit code \d+/.test(data.error),
    error_shape: shapeOf(data.error),
    is_interrupt: data.is_interrupt === true,
  };
  if (logFile) appendFileSync(logFile, JSON.stringify(row) + '\n', { mode: 0o600 });
  process.stdout.write(JSON.stringify({ continue: true }) + '\n');
}

readStdin().then(main, () => main('{}'));
