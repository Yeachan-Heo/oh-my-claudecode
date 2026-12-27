/**
 * Factory listener daemon (spec: OMC 软件工厂闭环, tracker issue #9).
 *
 * Resident intake daemon: transport adapters (smee/cloudflared/direct) live
 * outside the OMC boundary — the daemon only receives already-unpacked
 * webhook events as POSTs. It verifies the HMAC signature, enforces the repo
 * whitelist, applies the intake label gate (tracker issues) or the completed
 * CI failure gate (check-suite webhooks), and routes through the shared
 * routing pure function (T1 seam). v1 processes events serially.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'crypto';
import { createServer, type Server, type ServerResponse, type IncomingMessage } from 'http';
import { appendFileSync, mkdirSync, writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { decideNextStage, type ChainDirective, type RouteTable } from '../hooks/session-end/routing.js';
import { acquireChainSlot, releaseChainSlot } from '../hooks/session-end/guardrails.js';
import { AFK_INCLUDE_USER_SETTINGS_ENV, defaultSpawnFn, factoryLinkArgv, type SpawnContext, type SpawnNextTracker } from '../hooks/session-end/spawn-next.js';
import { DEFAULT_STALL_THRESHOLD_MS, detectStalledLinks, flagStall } from './watchdog.js';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { emitWatchEvent } from '../features/event-watch/emit.js';
import { githubWebhookEvent } from '../features/event-watch/github.js';
import type { WatchEvent } from '../features/event-watch/types.js';

export const INTAKE_LABEL = 'intake';
export const INTAKE_ROUTE_TABLE: RouteTable = { 'success:intake': { stage: 'intent', skill: 'intent' } };

/** CI check-suite failures feed the diagnose stage of the same chain. */
export const CI_ROUTE_TABLE: RouteTable = { 'failed:ci': { stage: 'diagnose', skill: 'debug' } };

/** GitHub issue webhook payload subset the daemon needs. */
export interface TrackerEvent {
  action?: string;
  repository?: { full_name?: string };
  label?: { name?: string };
  issue?: { number?: number; title?: string; html_url?: string; labels?: Array<{ name?: string }> };
}

/** GitHub check-run webhook payload subset the daemon needs (CI failure intake). */
export interface CheckRunEvent {
  action?: string;
  check_suite?: { conclusion?: string; head_branch?: string };
  repository?: { full_name?: string };
}

export function verifySignature(secret: string, rawBody: string, signatureHeader: string | undefined): boolean {
  if (!signatureHeader?.startsWith('sha256=')) return false;
  const provided = signatureHeader.slice('sha256='.length);
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
}

export type RouteOutcome =
  | { kind: 'routed'; directive: ChainDirective; issueNumber?: number; issueUrl?: string }
  | { kind: 'discarded'; reason: string }
  | { kind: 'rejected'; status: number; reason: string };

/** Pure intake decision: whitelist -> label gate -> shared routing seam. */
export function routeTrackerEvent(
  event: TrackerEvent,
  whitelist: ReadonlyArray<string>,
  table: RouteTable = INTAKE_ROUTE_TABLE,
): RouteOutcome {
  const repo = event.repository?.full_name;
  if (!repo || !whitelist.includes(repo)) {
    return { kind: 'rejected', status: 403, reason: `repository outside whitelist: ${repo ?? '(missing)'}` };
  }
  const hasIntakeLabel =
    event.action === 'labeled'
      ? event.label?.name === INTAKE_LABEL
      : event.action === 'opened' &&
        event.issue?.labels?.some((label) => label.name === INTAKE_LABEL);
  if (!hasIntakeLabel) return { kind: 'discarded', reason: `no ${INTAKE_LABEL} label (action: ${event.action ?? '?'})` };
  const directive = decideNextStage('success', 'intake', table);
  if (!directive) return { kind: 'discarded', reason: 'route table has no intake directive' };
  return { kind: 'routed', directive, issueNumber: event.issue?.number, issueUrl: event.issue?.html_url };
}

/**
 * Pure CI intake decision: whitelist -> completed/failure gate -> shared
 * routing seam. Same outcome shape as routeTrackerEvent so the listener
 * dispatches both webhook kinds uniformly.
 */
export function routeCheckFailure(
  event: CheckRunEvent,
  whitelist: ReadonlyArray<string>,
  table: RouteTable = CI_ROUTE_TABLE,
): RouteOutcome {
  const repo = event.repository?.full_name;
  if (!repo || !whitelist.includes(repo)) {
    return { kind: 'rejected', status: 403, reason: `repository outside whitelist: ${repo ?? '(missing)'}` };
  }
  const failed = event.action === 'completed' && event.check_suite?.conclusion === 'failure';
  if (!failed) {
    return { kind: 'discarded', reason: `not a failed check run (action: ${event.action ?? '?'}, conclusion: ${event.check_suite?.conclusion ?? '?'})` };
  }
  const directive = decideNextStage('failed', 'ci', table);
  if (!directive) return { kind: 'discarded', reason: 'route table has no ci directive' };
  return { kind: 'routed', directive };
}

export function buildIntentPrompt(directive: ChainDirective, issueNumber?: number, issueUrl?: string): string {
  const target = issueUrl ?? `(issue #${issueNumber ?? '?'})`;
  return `/${directive.skill} 处理 tracker 进货：${target}。追问以 issue 评论回贴；回写契约：docs/intents/<slug>/ = 内容，issue 评论 = 记录指针，标签转 needs-review。`;
}

export function buildDiagnosePrompt(directive: ChainDirective, repo: string, branch?: string): string {
  const target = branch ? `${repo}@${branch}` : repo;
  return `/${directive.skill} 处理 CI 失败：${target}。诊断失败原因并尝试修复；无法自动修复时留下诊断结论并停住（needs-human）。`;
}

const ISSUE_URL_PATTERN = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/;

function issueUrlMatchesRepo(issueUrl: string | undefined, repo: string): boolean {
  if (!issueUrl) return true;
  if (!ISSUE_URL_PATTERN.test(issueUrl)) return false;
  return issueUrl.startsWith(`https://github.com/${repo}/issues/`);
}

export interface ListenerConfig {
  port: number;
  secret: string;
  whitelist: ReadonlyArray<string>;
  cwd: string;
  host?: string; // defaults to 127.0.0.1 for localhost-only binding
}

export interface ListenerDeps {
  spawner?: (cmd: string, args: string[], ctx?: SpawnContext) => void;
  audit?: (record: Record<string, unknown>) => void;
  /** Test seam: overrides the one-shot stall check scheduling for spawned links. */
  scheduleStallCheck?: (session: string) => void;
  /** Sink for event-watch events raised by verified GitHub deliveries; defaults to the real notification path. */
  emitWatch?: (event: WatchEvent) => Promise<unknown>;
}

export interface EventResult {
  status: number;
  kind: 'accepted' | 'discarded' | 'rejected';
  detail: string;
}

function defaultAudit(cwd: string): (record: Record<string, unknown>) => void {
  const dir = join(getOmcRoot(cwd), 'state');
  return (record) => {
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, 'factory-listener-audit.jsonl'), `${JSON.stringify({ ...record, at: new Date().toISOString() })}\n`, 'utf8');
    } catch {
      // best-effort audit trail
    }
  };
}

/**
 * One-shot stall check for a spawned link: after the stall threshold, if the
 * pre-written ledger still has no routeTable and no 'enqueued' decision, the
 * link never made it to a SessionEnd handoff — flag it. Best-effort: watchdog
 * failures must never break the listener. Test seam via deps.scheduleStallCheck.
 */
function scheduleStallCheck(cwd: string, session: string, deps: ListenerDeps): void {
  if (deps.scheduleStallCheck) {
    deps.scheduleStallCheck(session);
    return;
  }
  const timer = setTimeout(() => {
    try {
      const factoryDir = join(getOmcRoot(cwd), 'state', 'factory');
      const stall = detectStalledLinks(factoryDir).find((s) => s.session === session);
      if (stall) flagStall(stall, { cwd });
    } catch {
      // watchdog is best-effort
    }
  }, DEFAULT_STALL_THRESHOLD_MS);
  timer.unref();
}

/** Shared spawn stage: serial guardrail -> pre-written ledger -> AFK link -> stall check. */
interface ChainLinkRequest {
  intentId: string;
  directive: ChainDirective;
  prompt: string;
  /** Tracker fields copied into the pre-written ledger (CI failures carry none). */
  tracker?: SpawnNextTracker;
  /** Extra audit fields for the routed record (issue pointer or CI target). */
  routedAuditFields?: Record<string, unknown>;
  config: ListenerConfig;
  deps: ListenerDeps;
  audit: (record: Record<string, unknown>) => void;
}

function spawnChainLink(req: ChainLinkRequest): EventResult {
  const slot = acquireChainSlot(req.intentId, join(getOmcRoot(req.config.cwd), 'state', 'factory'));
  if (!slot.allowed) {
    req.audit({ kind: 'discarded', reason: `guardrail: ${slot.reason}`, detail: slot.detail, intentId: req.intentId });
    return { status: 204, kind: 'discarded', detail: `guardrail ${slot.reason}: ${slot.detail}` };
  }

  const nextSessionId = randomUUID();
  const includeUserSettings = process.env[AFK_INCLUDE_USER_SETTINGS_ENV] === '1';
  const args = factoryLinkArgv(req.prompt, nextSessionId, [], [], includeUserSettings);
  const spawnCtx = { cwd: req.config.cwd };
  try {
    // Pre-write the first chain ledger so the spawned session's SessionEnd
    // finds it (route table falls back to the project's factory-routes.json).
    // Best-effort: a ledger write failure must not block spawning the link.
    try {
      const factoryDir = join(getOmcRoot(req.config.cwd), 'state', 'factory');
      mkdirSync(factoryDir, { recursive: true });
      writeFileSync(join(factoryDir, `chain-${nextSessionId}.json`), JSON.stringify({
        intentId: req.intentId,
        stage: req.directive.stage,
        includeUserSettings,
        ...(req.tracker ? { tracker: req.tracker } : {}),
      }, null, 2), 'utf8');
    } catch (error) {
      req.audit({ kind: 'discarded', reason: 'ledger write failed', detail: error instanceof Error ? error.message : String(error), session: nextSessionId });
    }
    if (req.deps.spawner) req.deps.spawner('claude', args, spawnCtx);
    else defaultSpawnFn('claude', args, spawnCtx);
    scheduleStallCheck(req.config.cwd, nextSessionId, req.deps);
  } finally {
    releaseChainSlot(slot);
  }
  req.audit({ kind: 'routed', stage: req.directive.stage, skill: req.directive.skill, ...req.routedAuditFields, session: nextSessionId });
  return { status: 202, kind: 'accepted', detail: `spawned ${req.directive.stage} session (${req.directive.skill})` };
}

/** Orchestrates one tracker event: audit rejections, discard noise, spawn routed sessions. */
export function processEvent(event: TrackerEvent, config: ListenerConfig, deps: ListenerDeps = {}): EventResult {
  const audit = deps.audit ?? defaultAudit(config.cwd);
  const outcome = routeTrackerEvent(event, config.whitelist);

  if (outcome.kind === 'rejected') {
    audit({ kind: 'rejected', status: outcome.status, reason: outcome.reason });
    return { status: outcome.status, kind: 'rejected', detail: outcome.reason };
  }
  if (outcome.kind === 'discarded') {
    return { status: 204, kind: 'discarded', detail: outcome.reason };
  }

  const repo = event.repository?.full_name ?? '';
  if (!issueUrlMatchesRepo(outcome.issueUrl, repo)) {
    audit({ kind: 'discarded', reason: 'issue url outside whitelisted repo', url: outcome.issueUrl });
    return { status: 204, kind: 'discarded', detail: 'issue url outside whitelisted repo' };
  }

  const intentId = `${repo}#${outcome.issueNumber ?? 0}`.replace(/[^\w.-]/g, '-');
  return spawnChainLink({
    intentId,
    directive: outcome.directive,
    prompt: buildIntentPrompt(outcome.directive, outcome.issueNumber, outcome.issueUrl),
    tracker: outcome.issueNumber !== undefined
      ? { repo, issue: outcome.issueNumber, nextLabel: 'needs-review', failedLabel: 'failed' }
      : undefined,
    routedAuditFields: { issue: outcome.issueUrl ?? outcome.issueNumber },
    config,
    deps,
    audit,
  });
}

/** Orchestrates one CI check-suite event: same guardrail/ledger/AFK flow, no tracker. */
export function processCheckFailureEvent(event: CheckRunEvent, config: ListenerConfig, deps: ListenerDeps = {}): EventResult {
  const audit = deps.audit ?? defaultAudit(config.cwd);
  const outcome = routeCheckFailure(event, config.whitelist);

  if (outcome.kind === 'rejected') {
    audit({ kind: 'rejected', status: outcome.status, reason: outcome.reason });
    return { status: outcome.status, kind: 'rejected', detail: outcome.reason };
  }
  if (outcome.kind === 'discarded') {
    return { status: 204, kind: 'discarded', detail: outcome.reason };
  }

  const repo = event.repository?.full_name ?? '';
  const branch = event.check_suite?.head_branch;
  const intentId = `${repo}:ci:${branch ?? 'unknown'}`.replace(/[^\w.-]/g, '-');
  return spawnChainLink({
    intentId,
    directive: outcome.directive,
    prompt: buildDiagnosePrompt(outcome.directive, repo, branch),
    routedAuditFields: { target: branch ? `${repo}@${branch}` : repo },
    config,
    deps,
    audit,
  });
}

function pidFilePath(cwd: string): string {
  return join(getOmcRoot(cwd), 'state', 'factory-listener.json');
}

export function startListener(config: ListenerConfig, deps: ListenerDeps = {}): Promise<Server> {
  if (!config.secret?.trim()) {
    throw new Error('HMAC secret is required and cannot be empty');
  }
  const startedAt = new Date().toISOString();
  const host = config.host || '127.0.0.1';
  let tail: Promise<void> = Promise.resolve();
  const server = createServer((req, res) => {
    // Serial v1: each request is fully handled (body drained -> verify ->
    // spawn) before the next one starts.
    tail = tail
      .then(() => handleRequest(req, res, config, deps, startedAt))
      .catch(() => {
        try { res.writeHead(500).end(); } catch { /* response already sent */ }
      });
  });
  return new Promise((resolve) => {
    server.listen(config.port, host, () => {
      mkdirSync(join(pidFilePath(config.cwd), '..'), { recursive: true });
      const addr = server.address();
      const portForLog = addr && typeof addr !== 'string' ? addr.port : config.port;
      const hostForLog = addr && typeof addr !== 'string' ? addr.address : host;
      writeFileSync(pidFilePath(config.cwd), JSON.stringify({ pid: process.pid, port: portForLog, host: hostForLog, startedAt }, null, 2));
      resolve(server);
    });
  });
}

export function stopListener(server: Server, cwd: string): void {
  try {
    unlinkSync(pidFilePath(cwd));
  } catch {
    // already gone
  }
  server.close();
}

export const MAX_BODY_BYTES = 1024 * 1024;

async function handleRequest(req: IncomingMessage, res: ServerResponse, config: ListenerConfig, deps: ListenerDeps, startedAt: string): Promise<void> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) {
      res.writeHead(413, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'payload too large' }));
      req.destroy();
      return;
    }
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');

  if (req.method === 'GET' && req.url === '/status') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pid: process.pid, port: config.port, startedAt }));
    return;
  }
  if (req.method !== 'POST') {
    res.writeHead(405).end();
    return;
  }

  const sig = req.headers['x-hub-signature-256'];
  if (!verifySignature(config.secret, raw, Array.isArray(sig) ? sig[0] : sig)) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid signature' }));
    return;
  }

  let event: TrackerEvent | CheckRunEvent;
  try {
    event = JSON.parse(raw) as TrackerEvent | CheckRunEvent;
  } catch {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid JSON' }));
    return;
  }

  // A body carrying check_suite is a CI check-run webhook; everything else is
  // tracker issue intake.
  const result = hasCheckSuite(event)
    ? processCheckFailureEvent(event, config, deps)
    : processEvent(event, config, deps);
  res.writeHead(result.status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(result));
  if (process.env.OMC_EVENT_WATCH === '1') {
    // Answered first: a slow notification platform must not hold GitHub's delivery open.
    void forwardWatchEvent(req.headers['x-github-event'], event, config, deps);
  }
}

/**
 * With OMC_EVENT_WATCH=1 a verified pull_request or workflow_run delivery for a
 * whitelisted repository is also reported as an event-watch event. The event id
 * matches the polling observer's, so the same change is sent once. Best-effort:
 * a failure here never changes the answer to GitHub.
 */
async function forwardWatchEvent(
  header: string | string[] | undefined,
  body: unknown,
  config: ListenerConfig,
  deps: ListenerDeps,
): Promise<void> {
  const watched = githubWebhookEvent(Array.isArray(header) ? header[0] : header, body);
  if (watched === null || !config.whitelist.includes(watched.projectName)) return;
  try {
    await (deps.emitWatch ?? ((event: WatchEvent) => emitWatchEvent(event)))(watched);
  } catch {
    // reporting failures are not the caller's problem
  }
}

function hasCheckSuite(event: TrackerEvent | CheckRunEvent): event is CheckRunEvent {
  return (event as Partial<CheckRunEvent>).check_suite !== undefined;
}
