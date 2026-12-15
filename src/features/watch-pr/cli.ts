#!/usr/bin/env node
import { constants as fsConstants, openSync, closeSync, fstatSync, readSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isSameEntryRealpath } from '../../utils/entrypoint.js';
import { resolve } from 'node:path';
import { parseWatchObservation } from './snapshots.js';
import { observeWatchStatus } from './stack-policy.js';

const MAX_INPUT_BYTES = 1024 * 1024;

function inputPath(args: readonly string[]): string {
  if (args.length === 1 && args[0] === '--status-only') return '-';
  if (args.length === 3 && args[0] === '--status-only' && args[1] === '--input' && args[2]) return args[2];
  throw new Error('usage: watch-pr --status-only [--input <file|->]; stdin is the default');
}

function readInput(path: string): string {
  const flags = process.platform === 'win32' ? 'r' : fsConstants.O_RDONLY | fsConstants.O_NONBLOCK;
  const fd = path === '-' ? 0 : openSync(path, flags);
  try {
    if (path !== '-' && !fstatSync(fd).isFile()) throw new Error('input must be a regular JSON file');
    const bytes = Buffer.alloc(MAX_INPUT_BYTES + 1);
    let size = 0;
    // A byte-bounded read, not a watch or retry loop. The stdin producer must close its stream.
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > MAX_INPUT_BYTES) throw new Error(`input exceeds ${MAX_INPUT_BYTES} bytes`);
    return bytes.subarray(0, size).toString('utf8');
  } finally {
    if (path !== '-') closeSync(fd);
  }
}

export function runWatchStatusCli(args: readonly string[]): number {
  try {
    const observation = parseWatchObservation(JSON.parse(readInput(inputPath(args))));
    const status = observeWatchStatus(observation);
    process.stdout.write(`${JSON.stringify(status)}\n`);
    return status.exitCode;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({
      schemaVersion: 1, kind: 'ERROR', reason: 'invalid-input', terminal: true, exitCode: 1,
      mergeAuthorized: false, queueComplete: false,
      detail: (error instanceof Error ? error.message : String(error)).slice(0, 4096),
    })}\n`);
    return 1;
  }
}

if (process.argv[1] && isSameEntryRealpath(pathToFileURL(resolve(process.argv[1])).href, import.meta.url))
  process.exitCode = runWatchStatusCli(process.argv.slice(2));
