#!/usr/bin/env node
// Local performance diagnosis: plan a profiling run or inspect a capture.
//
// Usage: see USAGE below.
// Exit 0 = JSON result on stdout.
// Exit 2 = invocation or input error; message on stderr, nothing on stdout.
//
// `plan` never executes the profiled command; it prints the argv to run.
// New subcommands register one entry in COMMANDS.

import { readFileSync, statSync } from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { stripLeadingUtf8Bom } from './lib/utf8-bom.mjs';
import { PerformanceInputError, planRecipe, summarizeProfile } from './lib/perf-profile.mjs';

hardenWindowsExeSearch();

const MAX_PROFILE_BYTES = 16 * 1024 * 1024;
const USAGE = [
  'Usage: perf-profile.mjs <command> [options]',
  '  plan --tool <pyinstrument|py-spy|memray|node-cpu|node-heap> --command-json <json-array> --output-directory <dir>',
  '  inspect --profile-json <file> [--top N]',
].join('\n');

class UsageError extends Error {}

function parseOptions(args, options) {
  try {
    return parseArgs({ args, options, strict: true, allowPositionals: false }).values;
  } catch (error) {
    throw new UsageError(error.message);
  }
}

function runPlan(args) {
  const values = parseOptions(args, {
    tool: { type: 'string' },
    'command-json': { type: 'string' },
    'output-directory': { type: 'string' },
  });
  if (values.tool === undefined || values['command-json'] === undefined || values['output-directory'] === undefined) {
    throw new UsageError('plan requires --tool, --command-json and --output-directory');
  }
  let command;
  try {
    command = JSON.parse(values['command-json']);
  } catch {
    throw new PerformanceInputError('--command-json must be a JSON array of strings');
  }
  return planRecipe({
    tool: values.tool,
    command,
    outputDirectory: values['output-directory'],
    platform: process.platform,
  });
}

function runInspect(args) {
  const values = parseOptions(args, {
    'profile-json': { type: 'string' },
    top: { type: 'string' },
  });
  if (values['profile-json'] === undefined) throw new UsageError('inspect requires --profile-json');
  const top = values.top === undefined ? 15 : Number(values.top);

  // Check the size before reading: an oversized capture is refused, never truncated.
  if (statSync(values['profile-json']).size > MAX_PROFILE_BYTES) {
    throw new PerformanceInputError('profile file exceeds 16 MiB; select a shorter capture');
  }
  const text = stripLeadingUtf8Bom(readFileSync(values['profile-json'], 'utf8'));
  if (!text.trim()) throw new PerformanceInputError('profile file is empty');
  let profile;
  try {
    profile = JSON.parse(text);
  } catch {
    throw new PerformanceInputError('profile file is not valid JSON');
  }
  return summarizeProfile(profile, { top });
}

const COMMANDS = new Map([
  ['plan', runPlan],
  ['inspect', runInspect],
]);

function main(argv) {
  const [name, ...rest] = argv;
  const run = COMMANDS.get(name);
  if (!run) {
    throw new UsageError(name === undefined ? 'missing command' : `unknown command: ${name}`);
  }
  return run(rest);
}

try {
  const result = main(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`perf-profile: ${error.message}\n`);
  if (error instanceof UsageError) process.stderr.write(`${USAGE}\n`);
  process.exitCode = 2;
}
