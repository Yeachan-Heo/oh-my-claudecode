#!/usr/bin/env node
// Batch engine CLI: bulk, independent model requests, one per plan item, answers written to target files.
// Off unless OMC_BATCH=1. Usage:
//   provider-batch check
//   provider-batch run <plan.json> [--dry-run] [--expect <digest>]
//   provider-batch collect <task-id> [--wait] [--timeout <seconds>] [--batch <remote-id>]
//   provider-batch retry <task-id> [--max-output-tokens <n>]
//   provider-batch cancel <task-id>
//   provider-batch list
//   provider-batch clean <task-id> [--force]
// The wire is chosen by batch.wireApi in the profile. Nothing here prints a key, a key file path or a request body.
'use strict';

const { loadProfile } = require('./lib/profile.cjs');
const { mask } = require('./lib/redact.cjs');
const { EXIT } = require('./lib/vocab.cjs');
const { BatchError } = require('./lib/batch-plan.cjs');
const { batchRoot } = require('./lib/batch-ledger.cjs');
const engine = require('./lib/batch-engine.cjs');
const anthropic = require('./lib/batch-client-anthropic.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

// Wires by the name batch.wireApi takes. DEFAULT_WIRE is the wire used when batch.wireApi is absent; none is the default yet.
const WIRES = Object.freeze({ [anthropic.name]: anthropic });
const DEFAULT_WIRE = null;

const USAGE = 'usage: provider-batch <check|run|collect|retry|cancel|list|clean> [arguments]';
const SHAPE = Object.freeze({
  check: { positional: 0, flags: [], values: [] },
  run: { positional: 1, flags: ['dry-run'], values: ['expect'] },
  collect: { positional: 1, flags: ['wait'], values: ['timeout', 'batch'] },
  retry: { positional: 1, flags: [], values: ['max-output-tokens'] },
  cancel: { positional: 1, flags: [], values: [] },
  list: { positional: 0, flags: [], values: [] },
  clean: { positional: 1, flags: ['force'], values: [] },
});

function selectWire(batch) {
  if (batch.wireApi === null) {
    if (DEFAULT_WIRE === null) throw new BatchError(EXIT.CONFIG, 'batch.wireApi is not set and this build has no default batch wire');
    return WIRES[DEFAULT_WIRE];
  }
  if (!Object.hasOwn(WIRES, batch.wireApi)) throw new BatchError(EXIT.CONFIG, `unknown batch.wireApi: ${batch.wireApi}`);
  return WIRES[batch.wireApi];
}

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
  if (positional.length !== shape.positional) throw new BatchError(EXIT.CONFIG, USAGE);
  return { command, positional, options };
}

const wholeNumber = (text, name) => {
  if (!/^[1-9][0-9]*$/.test(text)) throw new BatchError(EXIT.CONFIG, `--${name} must be a whole number above 0`);
  return Number(text);
};

async function main(argv, env) {
  const { command, positional, options } = parse(argv);
  if (env.OMC_BATCH !== '1') throw new BatchError(EXIT.CONFIG, 'batch is off: set OMC_BATCH=1 to use it');
  const { profile } = loadProfile(env);
  const wire = selectWire(profile.batch);
  const ctx = {
    profile,
    env,
    wire,
    baseUrl: profile.batch.baseUrl ?? wire.defaultBaseUrl,
    store: batchRoot(profile, env),
    root: process.cwd(),
  };
  const subject = positional[0];
  switch (command) {
    case 'check':
      return engine.check(ctx);
    case 'run':
      return engine.run(ctx, { planFile: subject, expect: options.expect, dryRun: options['dry-run'] === true });
    case 'collect':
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
