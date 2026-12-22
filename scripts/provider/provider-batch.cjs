#!/usr/bin/env node
// Batch engine CLI: bulk, independent model requests, one per plan item, answers written to target files.
// Off unless OMC_BATCH=1. Usage:
//   provider-batch check
//   provider-batch run <plan.json> [--dry-run] [--expect <digest>]
//   provider-batch collect <task-id> [--wait] [--timeout <seconds>] [--batch <remote-id>]
//   provider-batch collect --all-ready [--project]
//   provider-batch retry <task-id> [--max-output-tokens <n>]
//   provider-batch cancel <task-id>
//   provider-batch list
//   provider-batch clean <task-id> [--force]
// The wire is chosen by batch.wireApi in the profile. Nothing here prints a key, a key file path or a request body.
'use strict';

const { realpathSync } = require('node:fs');
const { mask } = require('./lib/redact.cjs');
const { EXIT } = require('./lib/vocab.cjs');
const { BatchError } = require('./lib/batch-plan.cjs');
const { contextOf } = require('./lib/batch-context.cjs');
const engine = require('./lib/batch-engine.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

// Wires by the name batch.wireApi takes. DEFAULT_WIRE is the wire used when batch.wireApi is absent; none is the default yet.
const WIRES = Object.freeze({ [anthropic.name]: anthropic });
const DEFAULT_WIRE = null;

const USAGE = 'usage: provider-batch <check|run|collect|retry|cancel|list|clean> [arguments]';
const SHAPE = Object.freeze({
  check: { positional: 0, flags: [], values: [] },
  run: { positional: 1, flags: ['dry-run'], values: ['expect'] },
  collect: { positional: 1, flags: ['wait', 'all-ready', 'project'], values: ['timeout', 'batch'] },
  retry: { positional: 1, flags: [], values: ['max-output-tokens'] },
  cancel: { positional: 1, flags: [], values: [] },
  list: { positional: 0, flags: [], values: [] },
  clean: { positional: 1, flags: ['force'], values: [] },
});

function parse(argv) {
  const [command, ...rest] = argv;
  const shape = Object.hasOwn(SHAPE, command) ? SHAPE[command] : null;
  if (shape === null) throw new BatchError(EXIT.CONFIG, USAGE);
  const positional = [];
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (shape.flags.includes(name)) {
      options[name] = true;
    } else if (shape.values.includes(name)) {
      const value = rest[i + 1];
      if (value === undefined || value.startsWith('--')) throw new BatchError(EXIT.CONFIG, `--${name} needs a value`);
      options[name] = value;
      i += 1;
    } else {
      throw new BatchError(EXIT.CONFIG, `unknown option for ${command}: ${arg}`);
    }
  }
  // collect --all-ready takes no task id, and --project only means something with it.
  const readyOnly = command === 'collect' && options['all-ready'] === true;
  if (readyOnly && (options.wait || options.timeout !== undefined || options.batch !== undefined)) throw new BatchError(EXIT.CONFIG, '--all-ready does not wait and takes no batch; drop --wait, --timeout and --batch');
  if (options.project && !readyOnly) throw new BatchError(EXIT.CONFIG, '--project needs collect --all-ready');
  if (positional.length !== (readyOnly ? 0 : shape.positional)) throw new BatchError(EXIT.CONFIG, USAGE);
  return { command, positional, options };
}

const wholeNumber = (text, name) => {
  if (!/^[1-9][0-9]*$/.test(text)) throw new BatchError(EXIT.CONFIG, `--${name} must be a whole number above 0`);
  return Number(text);
};

async function main(argv, env) {
  const { command, positional, options } = parse(argv);
  const root = process.cwd();
  const ctx = contextOf(env, root);
  const subject = positional[0];
  switch (command) {
    case 'check':
      return engine.check(ctx);
    case 'run':
      return engine.run(ctx, { planFile: subject, expect: options.expect, dryRun: options['dry-run'] === true });
    case 'collect':
      if (options['all-ready'] === true) {
        return engine.collectReady(ctx, { project: options.project === true ? realpathSync(root) : undefined });
      }
      return engine.collect(ctx, subject, {
        wait: options.wait === true,
        timeoutMs: options.timeout === undefined ? null : wholeNumber(options.timeout, 'timeout') * 1000,
        batchId: options.batch ?? null,
      });
    case 'retry':
      return engine.retry(ctx, subject, {
        maxOutputTokens: options['max-output-tokens'] === undefined ? undefined : wholeNumber(options['max-output-tokens'], 'max-output-tokens'),
      });
    case 'cancel':
      return engine.cancel(ctx, subject);
    case 'list':
      return engine.listTasks(ctx);
    case 'clean':
      return engine.clean(ctx, subject, { force: options.force === true });
    default:
      throw new BatchError(EXIT.CONFIG, USAGE);
  }
}

main(process.argv.slice(2), process.env).then(
  (lines) => {
    for (const line of lines) console.log(line);
  },
  (error) => {
    console.error(`provider-batch: ${mask(error.message)}`);
    process.exit(error.exit ?? EXIT.FAILURE);
  },
);
