'use strict';
// Batch plan: validation of the plan file, the frozen request snapshot, its digest and the worst-case cost gate.
// One item is one model request: the plan's shared rules are the system prompt, the source file is the user message,
// and the answer is written to the item's target. Every rule here runs before anything is sent.

const { createHash } = require('node:crypto');
const { readFileSync, realpathSync, statSync } = require('node:fs');
const { isAbsolute, join, sep } = require('node:path');
const { EXIT } = require('./vocab.cjs');

const MAX_SOURCE_BYTES = 1024 * 1024;
const PLAN_KEYS = Object.freeze(['version', 'model', 'maxOutputTokens', 'maxCostUsd', 'shared', 'items']);
const SHARED_KEYS = Object.freeze(['system', 'instructions']);
const ITEM_KEYS = Object.freeze(['id', 'source', 'target']);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// An error the user can act on: the message names the field or the missing setting and never prints a key.
class BatchError extends Error {
  constructor(exit, message) {
    super(message);
    this.name = 'BatchError';
    this.exit = exit;
  }
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const within = (root, path) => path === root || path.startsWith(root + sep);

function onlyKeys(object, allowed, what) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) throw new BatchError(EXIT.CONFIG, `${what}.${key} is not a known field`);
  }
}

// A relative path inside the project. Targets also refuse hidden segments (.git, .github, .omc, ...): a result must not create files that configure tools.
function relativePath(value, what, { target = false } = {}) {
  if (typeof value !== 'string' || value.trim() === '' || isAbsolute(value)) {
    throw new BatchError(EXIT.CONFIG, `${what} must be a relative path inside the project`);
  }
  const parts = value.split(/[\\/]+/);
  if (parts.includes('..')) throw new BatchError(EXIT.CONFIG, `${what} must not contain ..`);
  if (target && parts.some((part) => part.startsWith('.'))) {
    throw new BatchError(EXIT.CONFIG, `${what} must not be under a hidden path`);
  }
  return parts.filter((part) => part !== '').join('/');
}

// Targets that would collide on disk. One target inside another (a file and a directory of the same path) cannot both be
// written, and names that differ only in case are one file on a case-folding file system (darwin, win32). Both are refused
// before the paid submission, since neither exists yet when the preview runs.
function checkTargetPaths(targets) {
  const folded = process.platform === 'win32' || process.platform === 'darwin' ? (target) => target.toLowerCase() : (target) => target;
  const byKey = new Map();
  for (const target of targets) {
    const key = folded(target);
    const seen = byKey.get(key);
    if (seen !== undefined && seen !== target) {
      throw new BatchError(EXIT.CONFIG, `plan.items target ${target} differs from ${seen} only in case; this file system does not tell them apart`);
    }
    byKey.set(key, target);
  }
  for (const target of targets) {
    const parts = folded(target).split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = byKey.get(parts.slice(0, i).join('/'));
      if (parent !== undefined) {
        throw new BatchError(EXIT.CONFIG, `plan.items targets ${parent} and ${target} are one inside the other: a file and a directory cannot share a path`);
      }
    }
  }
}

// Validates the plan document and returns the normalized plan. Throws BatchError (exit 2).
function validatePlan(raw) {
  if (!isPlain(raw)) throw new BatchError(EXIT.CONFIG, 'the plan must be a JSON object');
  onlyKeys(raw, PLAN_KEYS, 'plan');
  if (raw.version !== 1) throw new BatchError(EXIT.CONFIG, 'plan.version must be 1');
  if (typeof raw.model !== 'string' || raw.model.trim() === '') throw new BatchError(EXIT.CONFIG, 'plan.model must be a non-empty string');
  if (!Number.isSafeInteger(raw.maxOutputTokens) || raw.maxOutputTokens < 1) {
    throw new BatchError(EXIT.CONFIG, 'plan.maxOutputTokens must be a positive whole number');
  }
  if (typeof raw.maxCostUsd !== 'number' || !Number.isFinite(raw.maxCostUsd) || raw.maxCostUsd <= 0) {
    throw new BatchError(EXIT.CONFIG, 'plan.maxCostUsd must be a positive number: the cost gate needs a finite bound');
  }
  const shared = raw.shared ?? {};
  if (!isPlain(shared)) throw new BatchError(EXIT.CONFIG, 'plan.shared must be an object');
  onlyKeys(shared, SHARED_KEYS, 'plan.shared');
  const parts = [];
  for (const key of SHARED_KEYS) {
    if (shared[key] === undefined) continue;
    if (typeof shared[key] !== 'string') throw new BatchError(EXIT.CONFIG, `plan.shared.${key} must be a string`);
    if (shared[key].trim() !== '') parts.push(shared[key]);
  }
  if (!Array.isArray(raw.items) || raw.items.length === 0) throw new BatchError(EXIT.CONFIG, 'plan.items must be a non-empty array');

  const ids = new Set();
  const targets = new Set();
  const items = raw.items.map((item, index) => {
    const what = `plan.items[${index}]`;
    if (!isPlain(item)) throw new BatchError(EXIT.CONFIG, `${what} must be an object`);
    onlyKeys(item, ITEM_KEYS, what);
    if (typeof item.id !== 'string' || !ID_RE.test(item.id)) {
      throw new BatchError(EXIT.CONFIG, `${what}.id must start with a letter or digit and use only letters, digits, "_" and "-"`);
    }
    if (ids.has(item.id)) throw new BatchError(EXIT.CONFIG, `${what}.id is used by another item`);
    ids.add(item.id);
    const target = relativePath(item.target, `${what}.target`, { target: true });
    if (targets.has(target)) throw new BatchError(EXIT.CONFIG, `${what}.target is used by another item`);
    targets.add(target);
    return { id: item.id, source: relativePath(item.source, `${what}.source`), target };
  });

  checkTargetPaths(items.map((item) => item.target));
  return {
    model: raw.model,
    maxOutputTokens: raw.maxOutputTokens,
    maxCostUsd: raw.maxCostUsd,
    system: parts.length > 0 ? parts.join('\n\n') : null,
    items,
  };
}

// Reads a source file inside the project. Returns its text; throws BatchError when it is missing, escapes the project, or is too large.
function readSource(realRoot, rel) {
  let real;
  try {
    real = realpathSync(join(realRoot, rel));
  } catch {
    throw new BatchError(EXIT.CONFIG, `source not found: ${rel}`);
  }
  if (!within(realRoot, real)) throw new BatchError(EXIT.CONFIG, `source escapes the project root: ${rel}`);
  const stat = statSync(real);
  if (!stat.isFile()) throw new BatchError(EXIT.CONFIG, `source is not a file: ${rel}`);
  if (stat.size > MAX_SOURCE_BYTES) throw new BatchError(EXIT.CONFIG, `source over 1 MB: ${rel}; split the document`);
  return readFileSync(real, 'utf8');
}

// Hash of a source as it is now, or null when it cannot be read inside the project. Used at delivery.
function currentSourceSha(realRoot, rel) {
  try {
    return sha256(readSource(realRoot, rel));
  } catch {
    return null;
  }
}

// Frozen snapshot of the items at one attempt. customId is the engine form <item>#<attempt>; the wire maps it.
function assemble(plan, realRoot, attempt, items = plan.items) {
  return items.map((item) => {
    const text = readSource(realRoot, item.source);
    return {
      id: item.id,
      source: item.source,
      target: item.target,
      sourceSha256: sha256(text),
      text,
      customId: `${item.id}#${attempt}`,
    };
  });
}

// Digest of what a submission would send: the preview and the submit must agree on it (run --expect).
function snapshotDigest({ wire, baseUrl, model, maxOutputTokens, system, items }) {
  const frozen = {
    wire,
    baseUrl,
    model,
    maxOutputTokens,
    system,
    items: items.map((item) => ({ id: item.id, target: item.target, sourceSha256: item.sourceSha256 })),
  };
  return sha256(JSON.stringify(frozen));
}

// Upper bound of the input cost: every byte of every request counts as one token (no token is shorter than one byte),
// and every item may use its full output cap. Thinking is not sent, so it adds nothing.
function worstCaseUsd(items, { system, maxOutputTokens }, prices) {
  const sharedBytes = system === null ? 0 : Buffer.byteLength(system);
  const inputBytes = items.reduce((sum, item) => sum + sharedBytes + Buffer.byteLength(item.text), 0);
  const outputTokens = items.length * maxOutputTokens;
  return (inputBytes * prices.input + outputTokens * prices.output) / 1e6;
}

// Prices are dollars per million tokens, given by the user. Missing or invalid prices refuse the gate.
function readPrices(env) {
  const names = ['OMC_BATCH_INPUT_PRICE_PER_1M_USD', 'OMC_BATCH_OUTPUT_PRICE_PER_1M_USD'];
  const values = names.map((name) => {
    const raw = String(env[name] ?? '').trim();
    const value = Number(raw);
    return raw !== '' && Number.isFinite(value) && value > 0 ? value : null;
  });
  const missing = names.filter((name, i) => values[i] === null);
  if (missing.length > 0) {
    throw new BatchError(EXIT.CONFIG, `the cost gate needs a positive price: set ${missing.join(' and ')}`);
  }
  return { input: values[0], output: values[1] };
}

function enforceCostGate(items, plan, prices) {
  const worst = worstCaseUsd(items, plan, prices);
  if (worst > plan.maxCostUsd) {
    throw new BatchError(EXIT.CONFIG, `worst-case cost $${worst.toFixed(4)} exceeds plan.maxCostUsd ${plan.maxCostUsd}`);
  }
  return worst;
}

module.exports = {
  BatchError,
  MAX_SOURCE_BYTES,
  assemble,
  currentSourceSha,
  enforceCostGate,
  readPrices,
  readSource,
  sha256,
  snapshotDigest,
  validatePlan,
  within,
  worstCaseUsd,
};
