'use strict';
// Batch engine: plan, submit, reconcile, collect, retry, cancel, list, clean, check. It talks to one wire
// (lib/batch-client-*.cjs) and keeps every fact in the ledger (lib/batch-ledger.cjs) before it acts on it.
// The design (ledger states, submit-unknown reconciliation, no-overwrite delivery, digest-pinned submission) is taken
// from qwen-code docs/design/2026-09-23-batch-api-design.md (Apache-2.0). No text or code was copied.
//
// Invariants:
// - The attempt is recorded as "intent" before the create request. A create answer that is lost, or a process that
// dies mid-request, leaves "intent" or "submit-unknown". Collect then looks for the batch in the provider list and
// adopts exactly one candidate; several candidates hold the items. A 5xx create answer with a complete list and no batch
// in the window rejects the attempt. A held submission waits for "collect <task> --batch <remote-id>", the batch the
// user names after checking the console. Nothing is resubmitted blindly.
// - Results apply only to the attempt that owns the item. A duplicate or unknown result line is ignored.
// - A target is written once. A target with other content is held, not overwritten. Symlinks are never followed.
// - Nothing is billed for a target that cannot be written: the preview, the real run and retry refuse it first. A hold
//   after the submission keeps the paid answer in the record, so retry delivers it without a second request.

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } = fs;
const { join, resolve } = require('node:path');
const { EXIT } = require('./vocab.cjs');
const { mask } = require('./redact.cjs');
const plan = require('./batch-plan.cjs');
const ledger = require('./batch-ledger.cjs');

const { BatchError } = plan;
const RECONCILE_BEFORE_MS = 60 * 1000;
const RECONCILE_AFTER_MS = 300 * 1000;
const WAIT_FIRST_MS = 10 * 1000;
const WAIT_MAX_MS = 60 * 1000;
const HELD_AMBIGUOUS = 'submission-ambiguous';
const HELD_SOURCE = 'source-changed';
const HELD_CONFLICT = 'target-conflict';
const HELD_UNSAFE = 'unsafe-target';
const HELD_WRITE = 'write-failed';
// Holds whose paid answer is kept in the record, so retry can deliver it once the target can be written.
const STORED_HOLDS = Object.freeze([HELD_CONFLICT, HELD_UNSAFE, HELD_WRITE]);
// Link errors of a filesystem without hard links (libuv reports FAT and exFAT as EISDIR): the answer is then written with an exclusive create instead.
const NO_LINK_CODES = Object.freeze(['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EISDIR']);
const DELIVERABLE_STOPS = Object.freeze(['end_turn', 'stop_sequence']);
const TRUNCATING_STOPS = Object.freeze(['max_tokens', 'model_context_window_exceeded']);

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const lstatOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};
const now = () => new Date().toISOString();
const sumCounts = (counts) => Object.values(counts).reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0);
// A 5xx answer to create: a gateway can send it after the provider created the batch, so it is not a definite refusal.
const isServerError = (status) => Number.isInteger(status) && status >= 500 && status <= 599;

function apiKeyOf(ctx) {
  const name = ctx.profile.batch.apiKeyEnv ?? ctx.wire.defaultKeyEnv;
  if (!name) throw new BatchError(EXIT.CONFIG, `batch.apiKeyEnv is not set; ${ctx.wire.name} has no default key variable`);
  const value = String(ctx.env[name] ?? '').trim();
  if (value === '') throw new BatchError(EXIT.MISSING, `${name} is not set; the batch key is read from that variable`);
  return value;
}

// A short fingerprint of the key, stored in the record. The key itself is never stored or printed.
const keyPinOf = (apiKey) => plan.sha256(apiKey).slice(0, 16);

// Collect, retry and cancel act only on the endpoint, wire and key that created the task.
function assertPinned(ctx, task, apiKey) {
  if (task.wire !== ctx.wire.name || task.baseUrl !== ctx.baseUrl || task.keyPin !== keyPinOf(apiKey)) {
    throw new BatchError(EXIT.CONFIG, `task ${task.id} was created with another endpoint, wire or key; refusing to act on it`);
  }
}

function requestsFor(ctx, assembled, attemptNo, maxOutputTokens, system, model) {
  return assembled.map((item) => {
    const customId = `${item.id}#${attemptNo}`;
    if (ctx.wire.customIdOf(customId).length > ctx.wire.customIdMax) {
      throw new BatchError(EXIT.CONFIG, `custom_id too long (max ${ctx.wire.customIdMax} characters on ${ctx.wire.name}): item ${item.id}`);
    }
    return { customId, model, maxTokens: maxOutputTokens, system, text: item.text };
  });
}

function readPlanFile(root, planFile) {
  let raw;
  try {
    raw = readFileSync(resolve(root, planFile), 'utf8');
  } catch {
    throw new BatchError(EXIT.CONFIG, `plan file is not readable: ${planFile}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new BatchError(EXIT.CONFIG, `plan file is not valid JSON: ${planFile}`);
  }
}

function newTaskId(store) {
  for (;;) {
    const id = randomBytes(8).toString('hex');
    if (!existsSync(join(store, id))) return id;
  }
}

// Records an attempt as intent, sends its requests, and records the outcome. Throws BatchError on any failure.
async function submitAttempt(ctx, task, dir, apiKey, assembled, attemptNo, maxOutputTokens, worstUsd) {
  const requests = requestsFor(ctx, assembled, attemptNo, maxOutputTokens, task.system, task.model);
  const byId = new Map(assembled.map((item) => [item.id, item]));
  for (const item of task.items) {
    const fresh = byId.get(item.id);
    if (!fresh) continue;
    Object.assign(item, { attempt: attemptNo, status: 'pending', reason: null, holdReason: null, sourceSha256: fresh.sourceSha256 });
  }
  const attempt = { n: attemptNo, state: 'intent', intentAt: now(), maxOutputTokens, worstUsd, requestCount: requests.length, remoteId: null, inputRef: null, uploadMayRemain: false, error: null, httpStatus: null };
  task.attempts.push(attempt);
  ledger.writeRecord(dir, task);

  let created;
  try {
    created = await ctx.wire.submit({ baseUrl: ctx.baseUrl, apiKey, requests });
  } catch (error) {
    attempt.error = error.message;
    attempt.httpStatus = error.status ?? null;
    attempt.uploadMayRemain = error.uploadMayRemain === true;
    attempt.inputRef = error.inputRef ?? null;
    if (error.definite === true) {
      attempt.state = 'rejected';
      for (const item of task.items) {
        if (item.attempt === attemptNo) Object.assign(item, { status: 'failed', reason: `submission rejected: ${error.message}` });
      }
      ledger.writeRecord(dir, task);
      if (error.uploadMayRemain === true) {
        throw new BatchError(EXIT.FAILURE, `task ${task.id}: submission rejected (${error.message}); no batch was created, retry is safe; the input file may have been stored at the provider, so check its console`);
      }
      throw new BatchError(EXIT.FAILURE, `task ${task.id}: submission rejected (${error.message}); nothing was created, retry is safe`);
    }
    attempt.state = 'submit-unknown';
    ledger.writeRecord(dir, task);
    throw new BatchError(EXIT.FAILURE, `task ${task.id}: submit-unknown (${error.message}); nothing was resubmitted; run "collect ${task.id}" to reconcile`);
  }
  attempt.state = 'submitted';
  attempt.remoteId = created.remoteId;
  attempt.inputRef = created.inputRef ?? null;
  ledger.writeRecord(dir, task);
  return [`task ${task.id}: submitted ${requests.length} requests as ${created.remoteId}`];
}

// Why a target cannot be written, or null. A directory on the path that is a symlink or not a directory, or a target that
// exists in any form, is refused. A missing directory is created at collect; nothing below it can exist yet.
function blockOf(realRoot, rel) {
  const parts = rel.split('/');
  let dir = realRoot;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    const stat = lstatOrNull(dir);
    if (stat === null) return null;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return 'crosses a symlink or a non-directory';
  }
  return lstatOrNull(join(dir, parts[parts.length - 1])) === null ? null : 'already exists';
}

// Checked before the paid submission, so a target that cannot be written is refused at the preview and the real run,
// not held after the batch was billed.
function blockedTargets(realRoot, assembled) {
  return assembled.flatMap((item) => {
    const reason = blockOf(realRoot, item.target);
    return reason === null ? [] : [`${item.target} (${reason})`];
  });
}

function refuseBlocked(blocked) {
  if (blocked.length > 0) {
    throw new BatchError(EXIT.CONFIG, `targets would not be written: ${blocked.join(', ')}; remove them or change the plan`);
  }
}

// Targets that an open task still owns: a pending or held item writes its target later, so a second run of the same plan would
// pay for the same files again. Refused before any request. `clean` drops the record and with it the claim.
function refuseOwned(ctx, assembled) {
  const owned = new Map();
  for (const id of ledger.listTaskIds(ctx.store)) {
    const task = ledger.readRecord(ledger.taskDir(ctx.store, id));
    for (const item of task.items) {
      if (item.status === 'pending' || item.status === 'held') owned.set(item.target, task.id);
    }
  }
  const clash = assembled.filter((item) => owned.has(item.target)).map((item) => `${item.target} (task ${owned.get(item.target)})`);
  if (clash.length > 0) {
    throw new BatchError(EXIT.CONFIG, `targets still owned by an open task: ${clash.join(', ')}; collect or clean that task first`);
  }
}

async function run(ctx, { planFile, expect, dryRun }) {
  const realRoot = realpathSync(ctx.root);
  const planDef = plan.validatePlan(readPlanFile(ctx.root, planFile));
  const assembled = plan.assemble(planDef, realRoot, 1);
  refuseBlocked(blockedTargets(realRoot, assembled));
  const prices = plan.readPrices(ctx.env);
  const worst = plan.enforceCostGate(assembled, planDef, prices);
  requestsFor(ctx, assembled, 1, planDef.maxOutputTokens, planDef.system, planDef.model);
  const digest = plan.snapshotDigest({
    wire: ctx.wire.name,
    baseUrl: ctx.baseUrl,
    model: planDef.model,
    maxOutputTokens: planDef.maxOutputTokens,
    system: planDef.system,
    items: assembled,
  });
  const preview = [
    `plan ok: ${assembled.length} items, model ${planDef.model}, wire ${ctx.wire.name}`,
    `worst-case cost: $${worst.toFixed(4)} of maxCostUsd ${planDef.maxCostUsd} (input counted in bytes, output at the cap)`,
    `snapshot digest: ${digest}`,
  ];
  if (dryRun) return [...preview, 'nothing was sent'];
  if (expect === undefined) throw new BatchError(EXIT.CONFIG, 'run needs --expect <digest> from run --dry-run; nothing was sent');
  if (expect !== digest) throw new BatchError(EXIT.CONFIG, 'the plan, a source or the settings changed since the preview; nothing was sent');
  ledger.ensurePrivateDir(ctx.store);
  // The ownership check, the task record and the submission run under the store lock. A second run of the same plan that starts
  // meanwhile is refused as busy, instead of seeing no task yet and paying for the same targets again.
  return ledger.withDirLock(ctx.store, async () => {
    refuseOwned(ctx, assembled);
    const apiKey = apiKeyOf(ctx);
    const id = newTaskId(ctx.store);
    const dir = ledger.taskDir(ctx.store, id);
    ledger.ensurePrivateDir(dir);
    const task = {
      id,
      createdAt: now(),
      root: realRoot,
      wire: ctx.wire.name,
      baseUrl: ctx.baseUrl,
      keyPin: keyPinOf(apiKey),
      model: planDef.model,
      maxOutputTokens: planDef.maxOutputTokens,
      maxCostUsd: planDef.maxCostUsd,
      system: planDef.system,
      items: assembled.map((item) => ({ id: item.id, source: item.source, target: item.target, sourceSha256: item.sourceSha256, attempt: 0, status: 'pending', reason: null, holdReason: null })),
      attempts: [],
    };
    // The task lock is taken on the new directory before its first record exists, and held until the outcome is recorded:
    // a collect of this task that runs meanwhile is refused as busy and cannot write over the submission.
    return ledger.withDirLock(dir, () => submitAttempt(ctx, task, dir, apiKey, assembled, 1, planDef.maxOutputTokens, worst));
  });
}

// Looks for the batch of an unknown submission among the provider's batches created in the window around the intent.
// Adopts it only when exactly one candidate matches; otherwise holds the items. Returns true when adopted.
async function reconcile(ctx, task, attempt, apiKey, lines, deadline) {
  const at = Date.parse(attempt.intentAt);
  // A wire that matches on its input file adopts only the batch built on the file the attempt uploaded. Without that file id nothing can be matched.
  const byInput = ctx.wire.matchOnInput === true;
  // The list is read back to the start of the window only: newer batches come first and older ones are not needed.
  const listed = byInput && attempt.inputRef === null ? [] : await ctx.wire.list({ baseUrl: ctx.baseUrl, apiKey, notBefore: at - RECONCILE_BEFORE_MS, deadline });
  // The list carries no custom_ids, so a batch of the same size from another run or tool cannot be told apart by content.
  const inWindow = listed.filter((batch) => {
    const created = Date.parse(batch.createdAt);
    return created >= at - RECONCILE_BEFORE_MS && created <= at + RECONCILE_AFTER_MS;
  });
  const candidates = byInput
    ? listed.filter((batch) => attempt.inputRef !== null && batch.inputRef === attempt.inputRef)
    : inWindow.filter((batch) => sumCounts(batch.requestCounts) === attempt.requestCount);
  // Adopt only when exactly one candidate matches. Without an input file match, the window must hold exactly one batch at all.
  if (candidates.length === 1 && (byInput || inWindow.length === 1)) {
    attempt.state = 'submitted';
    attempt.remoteId = candidates[0].remoteId;
    attempt.error = null;
    const basis = byInput ? 'built on its input file' : `the only one of ${attempt.requestCount} requests created in the window`;
    lines.push(`task ${task.id}: adopted batch ${attempt.remoteId}, ${basis}; nothing was resubmitted`);
    return true;
  }
  if (!byInput && inWindow.length === 0 && isServerError(attempt.httpStatus)) {
    // The list is complete (a partial one throws above) and holds no batch in the window, so the 5xx create answer created
    // nothing and retry is safe. The window is the one the list was read for: a local clock more than RECONCILE_BEFORE_MS
    // ahead of the provider places the batch before the window, and this check then misses it.
    attempt.state = 'rejected';
    for (const item of task.items) {
      if (item.attempt === attempt.n) Object.assign(item, { status: 'failed', reason: `submission rejected: HTTP ${attempt.httpStatus}; no batch in the window` });
    }
    lines.push(`task ${task.id}: attempt ${attempt.n} rejected: HTTP ${attempt.httpStatus} on create and no batch in the window; nothing was created, retry is safe`);
    return false;
  }
  attempt.state = 'held';
  const named = (byInput ? candidates : inWindow).map((batch) => `${batch.remoteId} (${sumCounts(batch.requestCounts)} requests)`).join(', ');
  const found = byInput
    ? (attempt.inputRef === null ? 'no input file id was recorded' : `${candidates.length} batches built on the input file (${named || 'none'})`)
    : `${inWindow.length} batches in the window (${named || 'none'})`;
  for (const item of task.items) {
    if (item.attempt === attempt.n) Object.assign(item, { status: 'held', holdReason: HELD_AMBIGUOUS, reason: found });
  }
  lines.push(`task ${task.id}: ${found}; the items are held and nothing was resubmitted; check the provider console before any action`);
  return false;
}

// A held submission names its batch: the user checked the provider console and gives the id. The batch must exist and have been
// created inside the window of the attempt, the window reconcile searches. It then becomes the submission and its held items
// return to pending, so the normal collect reads and delivers its answers. Nothing is written for a refused batch.
async function adoptHeld(ctx, task, attempt, apiKey, remoteId, lines, deadline) {
  const batch = await ctx.wire.status({ baseUrl: ctx.baseUrl, apiKey, remoteId, deadline });
  const at = Date.parse(attempt.intentAt);
  const created = Date.parse(batch.createdAt);
  if (!(created >= at - RECONCILE_BEFORE_MS && created <= at + RECONCILE_AFTER_MS)) {
    throw new BatchError(EXIT.CONFIG, `task ${task.id}: batch ${remoteId} was not created in the window of attempt ${attempt.n}; refusing it, nothing was recorded`);
  }
  attempt.state = 'submitted';
  attempt.remoteId = remoteId;
  attempt.error = null;
  for (const item of task.items) {
    if (item.attempt === attempt.n && item.status === 'held') Object.assign(item, { status: 'pending', holdReason: null, reason: null });
  }
  lines.push(`task ${task.id}: batch ${remoteId} named for attempt ${attempt.n}; its results are collected`);
}

// Writes one target once. Returns null on success, or the reason it was held.
function writeTarget(realRoot, rel, text) {
  const parts = rel.split('/');
  let dir = realRoot;
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    const stat = lstatOrNull(dir);
    if (stat === null) mkdirSync(dir, { mode: 0o755 });
    else if (stat.isSymbolicLink() || !stat.isDirectory()) return { holdReason: 'unsafe-target', reason: 'target path crosses a symlink or a non-directory' };
  }
  const file = join(dir, parts[parts.length - 1]);
  const stat = lstatOrNull(file);
  if (stat !== null) {
    if (stat.isSymbolicLink()) return { holdReason: 'unsafe-target', reason: 'target is a symlink' };
    let current = null;
    try {
      current = readFileSync(file, 'utf8');
    } catch {
      current = null;
    }
    if (current === text) return null;
    return { holdReason: 'target-conflict', reason: 'target exists with other content' };
  }
  // Written whole to a temporary file in the same directory, then linked to the target: link fails with EEXIST like wx,
  // and a failed or killed write never leaves a partial file under the target name.
  const tmp = join(dir, `.${parts[parts.length - 1]}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o644 });
    try {
      fs.linkSync(tmp, file);
    } catch (error) {
      if (!NO_LINK_CODES.includes(error.code)) throw error;
      // No hard links here: an exclusive create keeps the no-overwrite rule. A write that fails midway removes its partial
      // file, unless the file belongs to another writer (EEXIST).
      try {
        writeFileSync(file, text, { flag: 'wx', mode: 0o644 });
      } catch (writeError) {
        if (writeError.code !== 'EEXIST') rmSync(file, { force: true });
        throw writeError;
      }
    }
  } catch (error) {
    if (error.code === 'EEXIST') return { holdReason: 'target-conflict', reason: 'target exists with other content' };
    throw error;
  } finally {
    rmSync(tmp, { force: true });
  }
  return null;
}

// Classifies the result lines of the batch and writes the deliverable answers. Failed items keep a reason; held ones keep a hold reason.
function applyResults(task, attempt, rows, lines) {
  const realRoot = task.root;
  const owned = new Map(task.items.filter((item) => item.attempt === attempt.n && item.status === 'pending').map((item) => [item.id, item]));
  const byItem = new Map();
  let ignored = 0;
  for (const row of rows) {
    const at = row.customId === null ? -1 : row.customId.lastIndexOf('#');
    if (at < 0 || Number(row.customId.slice(at + 1)) !== attempt.n || !owned.has(row.customId.slice(0, at)) || byItem.has(row.customId.slice(0, at))) {
      ignored += 1;
      continue;
    }
    byItem.set(row.customId.slice(0, at), row);
  }
  for (const item of owned.values()) {
    const row = byItem.get(item.id);
    if (!row) {
      Object.assign(item, { status: 'failed', reason: 'no result line' });
      continue;
    }
    if (row.status !== 'succeeded') {
      Object.assign(item, { status: 'failed', reason: row.error ? `${row.status}: ${row.error}` : row.status });
      continue;
    }
    if (!DELIVERABLE_STOPS.includes(row.stopReason)) {
      // The text of any other stop is partial or a refusal notice: never the deliverable. Cut-off answers keep the
      // "truncated" prefix, which retry reads to ask for a larger output limit.
      const label = row.stopReason ?? 'missing';
      const reason = TRUNCATING_STOPS.includes(row.stopReason) ? `truncated: stop_reason ${label}` : `stop_reason ${label}`;
      Object.assign(item, { status: 'failed', reason });
      continue;
    }
    if (row.toolUse) {
      Object.assign(item, { status: 'failed', reason: 'tool call instead of text' });
      continue;
    }
    if (row.text.trim() === '') {
      Object.assign(item, { status: 'failed', reason: 'empty answer' });
      continue;
    }
    const sourceNow = plan.currentSourceSha(realRoot, item.source);
    if (sourceNow !== item.sourceSha256) {
      Object.assign(item, { status: 'held', holdReason: HELD_SOURCE, reason: 'source changed since submission; retry resubmits it against the new source' });
      continue;
    }
    let outcome;
    try {
      outcome = writeTarget(realRoot, item.target, row.text);
    } catch (error) {
      // An I/O error (ENOSPC, EACCES, ...) holds this item with its paid answer: retry delivers the stored answer and
      // never bills the item again. The rest of the batch is delivered.
      Object.assign(item, { status: 'held', holdReason: HELD_WRITE, reason: `write failed: ${error.code ?? error.message}; the answer is stored, retry delivers it`, heldText: row.text });
      continue;
    }
    if (outcome === null) {
      Object.assign(item, { status: 'delivered', reason: null });
    } else {
      // The paid answer is kept in the record, so retry can deliver it once the target can be written.
      Object.assign(item, { status: 'held', holdReason: outcome.holdReason, reason: `${outcome.reason}; the answer is stored, retry delivers it once the target is free`, heldText: row.text });
    }
  }
  if (ignored > 0) lines.push(`task ${task.id}: ${ignored} result lines ignored (unknown or duplicated custom_id)`);
}

// Delivers stored answers whose target is now free or already holds the same text. A stored answer is only delivered for
// the source it was made from: a changed source drops it, and retry resubmits the item. Lines report each item; an item
// that is still blocked keeps its stored answer.
function reapplyHeld(task) {
  const lines = [];
  for (const item of task.items) {
    if (item.status !== 'held' || !STORED_HOLDS.includes(item.holdReason) || typeof item.heldText !== 'string') continue;
    if (plan.currentSourceSha(task.root, item.source) !== item.sourceSha256) {
      Object.assign(item, { holdReason: HELD_SOURCE, reason: 'source changed since submission; retry resubmits it against the new source', heldText: undefined });
      lines.push(`task ${task.id}: ${item.id} source changed since submission; the stored answer is dropped`);
      continue;
    }
    let outcome;
    try {
      outcome = writeTarget(task.root, item.target, item.heldText);
    } catch (error) {
      lines.push(`task ${task.id}: ${item.id} still held (write failed: ${error.code ?? error.message})`);
      continue;
    }
    if (outcome === null) {
      Object.assign(item, { status: 'delivered', reason: null, holdReason: null, heldText: undefined });
      lines.push(`task ${task.id}: ${item.id} delivered from the stored answer`);
    } else {
      lines.push(`task ${task.id}: ${item.id} still held (${outcome.reason})`);
    }
  }
  return lines;
}

function summaryOf(task, attempt) {
  const items = task.items.filter((item) => item.attempt === attempt.n);
  const count = (status) => items.filter((item) => item.status === status).length;
  const delivered = count('delivered');
  const failed = count('failed');
  const held = count('held');
  const head = `task ${task.id}: ${delivered} delivered, ${failed} failed${held > 0 ? `, ${held} held` : ''}`;
  const detail = (item) => {
    if (item.status === 'held') return ` (${item.holdReason}: ${item.reason})`;
    return item.reason ? ` (${item.reason})` : '';
  };
  return [head, ...items.map((item) => `  ${item.id}: ${item.status}${detail(item)}`)];
}

// One pass over the task under its lock. Returns { settled, lines }. batchId names the batch of a held attempt (null otherwise).
// Every read of the batch is bounded by the deadline (epoch ms; Infinity without --timeout).
async function collectOnce(ctx, dir, batchId = null, deadline = Infinity) {
  const task = ledger.readRecord(dir);
  const apiKey = apiKeyOf(ctx);
  assertPinned(ctx, task, apiKey);
  const attempt = task.attempts.at(-1);
  const lines = [];
  if (batchId !== null) {
    if (attempt.state !== 'held') throw new BatchError(EXIT.CONFIG, `task ${task.id}: --batch names the batch of a held submission; attempt ${attempt.n} is ${attempt.state}`);
    await adoptHeld(ctx, task, attempt, apiKey, batchId, lines, deadline);
    ledger.writeRecord(dir, task);
  }
  if (attempt.state === 'intent' || attempt.state === 'submit-unknown') {
    await reconcile(ctx, task, attempt, apiKey, lines, deadline);
    ledger.writeRecord(dir, task);
  }
  if (attempt.state === 'submitted') {
    const status = await ctx.wire.status({ baseUrl: ctx.baseUrl, apiKey, remoteId: attempt.remoteId, deadline });
    if (status.processingStatus !== 'ended') {
      lines.push(`task ${task.id}: batch ${attempt.remoteId} ${status.processingStatus ?? 'unknown'}`);
      return { settled: false, lines };
    }
    if (!status.resultsUrl && !status.errorUrl && status.endedWithoutResults !== true) throw new BatchError(EXIT.FAILURE, `task ${task.id}: batch ${attempt.remoteId} ended without a results_url; collect again`);
    if (status.resultsUrl || status.errorUrl) {
      // Both files are read: a batch can carry answers in its output file and failures in its error file.
      const rows = await ctx.wire.results({ baseUrl: ctx.baseUrl, apiKey, remoteId: attempt.remoteId, resultsUrl: status.resultsUrl ?? null, errorUrl: status.errorUrl ?? null, deadline });
      applyResults(task, attempt, rows, lines);
    } else {
      // A batch that ended with no results file (failed, expired, cancelled) fails the items of this attempt with its status.
      for (const item of task.items) {
        if (item.attempt === attempt.n && item.status === 'pending') Object.assign(item, { status: 'failed', reason: `batch ${status.batchStatus}: no results file` });
      }
    }
    attempt.state = 'collected';
    ledger.writeRecord(dir, task);
  }
  if (attempt.state === 'held') {
    lines.push(`task ${task.id}: attempt ${attempt.n} is held; check the provider console, then collect ${task.id} --batch <remote-id> names the batch of this submission; retry is refused until then`);
    return { settled: true, lines };
  }
  if (attempt.state === 'collected' || attempt.state === 'rejected') {
    lines.push(...summaryOf(task, attempt));
    return { settled: true, lines };
  }
  throw new BatchError(EXIT.FAILURE, `task ${task.id}: attempt ${attempt.n} is ${attempt.state}`);
}

// A read of the batch cut short at the deadline is not a failure of the task: the wait reports it as still running. The wire marks
// such a failure (atDeadline) when its timer fires at the deadline, so this does not compare the clock.
function stalledAtDeadline(taskId) {
  return (error) => {
    if (error?.atDeadline !== true) throw error;
    // The line names the error that stopped the read; a Retry-After the provider sent is passed on to the --wait pause.
    return { settled: false, lines: [`task ${taskId}: a read of the batch stalled at the timeout (${error.message}); collect again later`], retryAfterMs: error.retryAfterMs ?? null };
  };
}

async function collect(ctx, taskId, { wait, timeoutMs, batchId = null }) {
  const dir = ledger.taskDir(ctx.store, taskId);
  const started = Date.now();
  const deadline = timeoutMs === null ? Infinity : started + timeoutMs;
  let delay = WAIT_FIRST_MS;
  let named = batchId;
  for (;;) {
    // The named batch is taken once: after it the attempt is no longer held.
    const outcome = await ledger.withLock(dir, () => collectOnce(ctx, dir, named, deadline).catch(stalledAtDeadline(taskId)));
    named = null;
    if (outcome.settled || !wait) return outcome.lines;
    if (timeoutMs !== null && Date.now() - started >= timeoutMs) {
      return [...outcome.lines, `task ${taskId}: still running after the timeout; collect again later`];
    }
    // A Retry-After the provider sent is waited out, but not past the timeout: the next read then runs at the deadline.
    const remaining = deadline - Date.now();
    await sleep(Math.max(delay, Math.min(outcome.retryAfterMs ?? 0, remaining)));
    delay = Math.min(delay * 2, WAIT_MAX_MS);
  }
}

async function retry(ctx, taskId, { maxOutputTokens }) {
  const dir = ledger.taskDir(ctx.store, taskId);
  return ledger.withLock(dir, async () => {
    const task = ledger.readRecord(dir);
    const apiKey = apiKeyOf(ctx);
    assertPinned(ctx, task, apiKey);
    const last = task.attempts.at(-1);
    if (last.state !== 'collected' && last.state !== 'rejected') {
      const hint = last.state === 'held' ? ` (name its batch with collect ${task.id} --batch <remote-id>)` : '';
      throw new BatchError(EXIT.CONFIG, `task ${task.id}: attempt ${last.n} is ${last.state}; collect it first${hint}`);
    }
    const delivered = reapplyHeld(task);
    if (delivered.length > 0) ledger.writeRecord(dir, task);
    const eligible = task.items.filter((item) => item.status === 'failed' || (item.status === 'held' && item.holdReason === HELD_SOURCE));
    if (eligible.length === 0) return [...delivered, `task ${task.id}: nothing to retry`];
    const truncated = eligible.filter((item) => item.status === 'failed' && item.reason?.startsWith('truncated')).length;
    if (truncated > 0 && maxOutputTokens === undefined) {
      throw new BatchError(EXIT.CONFIG, `task ${task.id}: ${truncated} truncated items need --max-output-tokens above ${last.maxOutputTokens}`);
    }
    if (maxOutputTokens !== undefined && maxOutputTokens <= last.maxOutputTokens) {
      throw new BatchError(EXIT.CONFIG, `task ${task.id}: --max-output-tokens must be above ${last.maxOutputTokens}`);
    }
    const limit = maxOutputTokens ?? last.maxOutputTokens;
    const realRoot = task.root;
    const assembled = plan.assemble({ items: eligible.map((item) => ({ id: item.id, source: item.source, target: item.target })) }, realRoot, last.n + 1);
    refuseBlocked(blockedTargets(realRoot, assembled));
    // maxCostUsd bounds the whole task: every attempt that may have been billed counts with its worst case, not only this one.
    const worst = plan.worstCaseUsd(assembled, { system: task.system, maxOutputTokens: limit }, plan.readPrices(ctx.env));
    const spent = task.attempts.filter((a) => a.state !== 'rejected').reduce((sum, a) => sum + a.worstUsd, 0);
    if (spent + worst > task.maxCostUsd) {
      throw new BatchError(EXIT.CONFIG, `task ${task.id}: cumulative worst case $${(spent + worst).toFixed(4)} (earlier attempts $${spent.toFixed(4)}, attempt ${last.n + 1} $${worst.toFixed(4)}) exceeds plan.maxCostUsd ${task.maxCostUsd}`);
    }
    return submitAttempt(ctx, task, dir, apiKey, assembled, last.n + 1, limit, worst);
  });
}

async function cancel(ctx, taskId) {
  const dir = ledger.taskDir(ctx.store, taskId);
  return ledger.withLock(dir, async () => {
    const task = ledger.readRecord(dir);
    const apiKey = apiKeyOf(ctx);
    assertPinned(ctx, task, apiKey);
    const last = task.attempts.at(-1);
    if (last.state !== 'submitted') throw new BatchError(EXIT.CONFIG, `task ${task.id}: no active batch to cancel (attempt ${last.n} is ${last.state})`);
    const result = await ctx.wire.cancel({ baseUrl: ctx.baseUrl, apiKey, remoteId: last.remoteId });
    return [`task ${task.id}: batch ${last.remoteId} ${result.processingStatus ?? 'cancel requested'}; finished requests are still billed; collect to settle the items`];
  });
}

// Local records only: no key is read and no network is used.
function listTasks(ctx) {
  const tasks = ledger.listTaskIds(ctx.store).map((id) => ledger.readRecord(ledger.taskDir(ctx.store, id)));
  tasks.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return tasks.map((task) => {
    const last = task.attempts.at(-1);
    const count = (status) => task.items.filter((item) => item.status === status).length;
    return `${task.id}  ${last.state}  attempt ${last.n}  ${task.wire}  delivered ${count('delivered')}  failed ${count('failed')}  held ${count('held')}  pending ${count('pending')}`;
  });
}

// Deletes the local record. Refused while a batch may still be open, unless forced. Cancels nothing. For a settled task the
// remote files of every attempt are removed first; when that fails the record stays, so clean can run again, unless --force
// deletes it anyway and names the remote files that may remain.
async function clean(ctx, taskId, { force }) {
  const dir = ledger.taskDir(ctx.store, taskId);
  return ledger.withLock(dir, async () => {
    const task = ledger.readRecord(dir);
    const last = task.attempts.at(-1);
    const settled = last.state === 'collected' || last.state === 'rejected';
    if (!force && !settled) {
      throw new BatchError(EXIT.CONFIG, `task ${task.id}: attempt ${last.n} is ${last.state}; a batch may still be open; use --force to delete the record anyway`);
    }
    // A held item keeps its paid answer in the record, the only copy of that output: it goes only with --force.
    const stored = task.items.filter((item) => item.status === 'held' && typeof item.heldText === 'string').length;
    if (!force && stored > 0) {
      throw new BatchError(EXIT.CONFIG, `task ${task.id}: ${stored} held item(s) hold a paid answer; run retry first or use --force`);
    }
    const removes = settled && typeof ctx.wire.removeFiles === 'function';
    // Without --force a failed removal keeps the record, so clean can run again. With --force the record goes anyway, and the
    // warning names the remote files that may remain.
    let remoteFailure = null;
    if (removes) {
      try {
        await removeRemote(ctx, task);
      } catch (error) {
        if (!force) throw error;
        remoteFailure = mask(error.message);
      }
    }
    // An upload whose answer was lost or was a 5xx may have stored an input file that no attempt holds an id for. removeRemote cannot
    // reach that file, so the report says so instead of claiming that every remote file was removed.
    const unknownFiles = task.attempts.filter((a) => a.uploadMayRemain === true && a.inputRef === null).map((a) => a.n);
    const may = unknownFiles.length === 0
      ? ''
      : `; attempt ${unknownFiles.join(', ')} may have stored an input file at the provider that the record holds no id for; check the provider console`;
    ledger.rmTask(dir);
    if (remoteFailure !== null) return [`${remoteFailure}; record deleted with --force; check the provider console for the remote files${may}`];
    if (removes) return [`task ${task.id}: record deleted; ${unknownFiles.length === 0 ? 'remote files removed' : 'known remote files removed'}; no batch was cancelled${may}`];
    if (settled) return [`task ${task.id}: record deleted; no batch was cancelled${may}`];
    return [`task ${task.id}: record deleted; no batch was cancelled; remote files of the open attempt were kept${may}`];
  });
}

// Removes the remote files of every attempt of a settled task. Throws: a key that is missing or is not the one the task was
// created with, or a removal the provider refused.
async function removeRemote(ctx, task) {
  const apiKey = apiKeyOf(ctx);
  assertPinned(ctx, task, apiKey);
  for (const attempt of task.attempts) {
    if (attempt.inputRef === null && attempt.remoteId === null) continue;
    try {
      await ctx.wire.removeFiles({ baseUrl: ctx.baseUrl, apiKey, remoteId: attempt.remoteId, inputRef: attempt.inputRef });
    } catch (error) {
      throw new BatchError(EXIT.FAILURE, `task ${task.id}: remote files were not removed (${mask(error.message)})`);
    }
  }
}

// The open tasks of the project (every project when `project` is undefined): the records that have not settled yet.
function openTasks(ctx, project) {
  const open = [];
  for (const id of ledger.listTaskIds(ctx.store)) {
    const dir = ledger.taskDir(ctx.store, id);
    let task;
    try {
      task = ledger.readRecord(dir);
    } catch {
      continue;
    }
    if (project !== undefined && task.root !== project) continue;
    const last = task.attempts.at(-1);
    if (last.state === 'collected' || last.state === 'rejected' || last.state === 'held') continue;
    open.push({ id, dir });
  }
  return open;
}

// The manual collect --all-ready: collects each open task of the project once, without waiting. Returns the lines of the tasks that
// settled in this pass; a failing task adds one line and the others still run.
async function collectReady(ctx, { project }) {
  const lines = [];
  for (const { id, dir } of openTasks(ctx, project)) {
    try {
      const outcome = await ledger.withLock(dir, () => collectOnce(ctx, dir));
      if (outcome.settled) lines.push(...outcome.lines);
    } catch (error) {
      lines.push(`task ${id}: not collected (${mask(error.message)})`);
    }
  }
  return lines;
}

// The SessionStart collect: settles each open task of the project once, without waiting. The lines of a task it settles are kept as
// its notice on the record until confirmNotices clears them, so a line the session never received is offered by the next SessionStart.
// Returns every pending notice of the project as { id, lines }. A task that is busy or fails stays open and adds no line here: the
// next SessionStart retries it, and collect --all-ready reports the failure. No task starts at or after `deadline`, and the batch
// reads end at `readDeadline` (both epoch ms): a slow read cannot hold the lines of the other tasks past the caller's bound.
async function sessionNotices(ctx, { project, deadline, readDeadline }) {
  for (const { dir } of openTasks(ctx, project)) {
    if (deadline !== undefined && Date.now() >= deadline) break;
    try {
      await ledger.withLock(dir, async () => {
        const outcome = await collectOnce(ctx, dir, null, readDeadline);
        if (outcome.settled && outcome.lines.length > 0) {
          const task = ledger.readRecord(dir);
          task.notice = outcome.lines;
          ledger.writeRecord(dir, task);
        }
      });
    } catch {
      // Busy, or failing: the task stays open for the next SessionStart.
    }
  }
  const notices = [];
  for (const id of ledger.listTaskIds(ctx.store)) {
    let task;
    try {
      task = ledger.readRecord(ledger.taskDir(ctx.store, id));
    } catch {
      continue;
    }
    if (task.root === project && Array.isArray(task.notice) && task.notice.length > 0) notices.push({ id, lines: task.notice });
  }
  return notices;
}

// Clears the notices a session received. A notice that changed meanwhile, or a task that is busy, keeps its notice: a line is cleared
// only once it has reached the user, so a repeat is possible and a loss is not.
async function confirmNotices(ctx, notices) {
  for (const { id, lines } of notices) {
    const dir = ledger.taskDir(ctx.store, id);
    try {
      await ledger.withLock(dir, async () => {
        const task = ledger.readRecord(dir);
        if (JSON.stringify(task.notice) !== JSON.stringify(lines)) return;
        delete task.notice;
        ledger.writeRecord(dir, task);
      });
    } catch {
      // Busy, or the record is gone: the notice stays until the next SessionStart finds it.
    }
  }
}

async function check(ctx) {
  const apiKey = apiKeyOf(ctx);
  await ctx.wire.probe({ baseUrl: ctx.baseUrl, apiKey });
  return [`ok: ${ctx.wire.name} at ${ctx.baseUrl} accepted the key; nothing was billed`];
}

// writeTarget is exported for the unit test of the write without hard links; the CLI uses the functions above.
module.exports = { run, collect, collectReady, sessionNotices, confirmNotices, retry, cancel, listTasks, clean, check, writeTarget, BatchError };
