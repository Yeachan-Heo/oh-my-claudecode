/**
 * Alias Resolver — issue #3706
 *
 * Maps legacy workflow / skill / command aliases to the four Tier-0
 * canonical workflows (`plan`, `execute`, `review`, `verify`) or the
 * maintainer-only `omc release` authority. Provides:
 *  - one concise actionable warning per alias per session (default)
 *  - diagnostics mapping/telemetry retention
 *  - temporary automation opt-out
 *  - usage receipts (machine-readable)
 *  - resolver flag rollback (`OMC_ALIAS_RESOLVER_ENABLED`)
 *
 * Design contract: docs/design/ISSUE-3698-LIGHTWEIGHT-WORKFLOW-PLAN.md
 * Plan head: 0a91273e61dbbd47eb0af4c02844409251e08398
 * Epic: #3698, child: #3706
 *
 * This module is intentionally additive and dependency-light. When the
 * prerequisite registry (#3703) lands, this resolver adapts to that
 * registry via a narrow adapter seam (see `resolveWorkflowAliasViaRegistry`
 * hook). The resolver flag gates all behavior so a rollout issue can fall
 * back to legacy mapping without a code revert.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'fs';
import { join } from 'path';
import { getOmcRoot, resolveToWorktreeRoot } from '../lib/worktree-paths.js';
// ---------------------------------------------------------------------------
// Tier-0 contract
// ---------------------------------------------------------------------------
export const TIER0_WORKFLOWS = ['plan', 'deep-interview', 'ralplan', 'execute', 'review', 'verify'];
// Tier-0 workflows are themselves canonical; they appear as keys with isAlias=false
const CANONICAL_SET = new Set(TIER0_WORKFLOWS);
/**
 * 5.0.0 retired the legacy workflow aliases outright under the major-version
 * carve-out (see alias-retirement/policy.ts). Removed entirely rather than
 * aliased: ultrawork, ultraqa, ultrapilot, swarm, pipeline,
 * merge-readiness, deep-dive, sciomc, ccg, omc-teams, mcp-setup, learner,
 * writer-memory, local-build-reminder, setup, omc-reference.
 *
 * Entries that remain are genuine aliases only. Skills the registry marks
 * `decision: 'keep'` (team, autopilot, autoresearch, ai-slop-cleaner,
 * visual-verdict, self-improve) are deliberately absent — listing a kept skill
 * here would rewrite a direct invocation into something else.
 */
export const ALIAS_REGISTRY = [
    // ---- Canonical self-entries (isAlias=false at resolve time) ----
    { alias: 'verify', canonical: 'verify', tier0: 'verify', owner: 'workflow-registry', description: 'verify (Tier-0 canonical)', removalMilestone: 'canonical', isWorkflowAlias: true },
    // ---- Utility compatibility alias ----
    { alias: 'psm', canonical: 'project-session-manager', owner: 'workflow-registry', description: 'psm → project-session-manager', removalMilestone: 'short-name convenience alias; retained by owner direction', isWorkflowAlias: false },
    // ---- Maintainer-only release ----
    { alias: 'release', canonical: 'omc-release', owner: 'maintainers', description: 'release → maintainer-only omc release', removalMilestone: 'compatibility alias during migration; never auto-removed without owner approval', isWorkflowAlias: true },
];
const aliasLookup = new Map();
for (const e of ALIAS_REGISTRY) {
    aliasLookup.set(e.alias.toLowerCase(), e);
}
// ---------------------------------------------------------------------------
// Resolver flag (rollback)
// ---------------------------------------------------------------------------
export function isResolverEnabled() {
    const env = process.env.OMC_ALIAS_RESOLVER_ENABLED;
    if (env !== undefined) {
        const v = env.trim().toLowerCase();
        if (v === '0' || v === 'false' || v === 'off' || v === 'disabled')
            return false;
        if (v === '1' || v === 'true' || v === 'on' || v === 'enabled')
            return true;
    }
    // Also respect generic disable env
    if (process.env.OMC_DISABLE_ALIAS_RESOLVER === '1')
        return false;
    return true;
}
// ---------------------------------------------------------------------------
// Warning opt-out (temporary automation opt-out)
// ---------------------------------------------------------------------------
export function isWarningOptedOut() {
    const env = process.env.OMC_ALIAS_WARNINGS ?? process.env.OMC_ALIAS_WARNING_OPT_OUT ?? process.env.OMC_ALIAS_NO_WARNING;
    if (env !== undefined) {
        const v = env.trim().toLowerCase();
        const hasWarningsKey = process.env.OMC_ALIAS_WARNINGS !== undefined;
        if (['0', 'false', 'off', '1', 'true', 'disabled', 'enabled', 'on', 'no', 'yes'].includes(v)) {
            if (hasWarningsKey) {
                if (['0', 'false', 'off', 'disabled', 'no'].includes(v))
                    return true;
                return false;
            }
            return ['1', 'true', 'on', 'enabled', 'yes'].includes(v);
        }
    }
    if (process.env.OMC_ALIAS_WARNINGS_DISABLED === '1')
        return true;
    // Automation noise: when OMC_QUIET is set, suppress alias warnings as well (bounded)
    const quiet = process.env.OMC_QUIET;
    if (quiet !== undefined) {
        const q = Number.parseInt(quiet, 10);
        if (!Number.isNaN(q) && q >= 1)
            return true;
    }
    return false;
}
// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------
export function normalizeWorkflowInput(raw) {
    if (typeof raw !== 'string')
        return '';
    let s = raw.trim().toLowerCase();
    // strip leading slash/command prefixes
    s = s.replace(/^\/(?:oh-my-claudecode:|omc:)?/i, '');
    s = s.replace(/^omc:/i, '');
    s = s.replace(/^oh-my-claudecode:/i, '');
    // strip trailing punctuation that sometimes follows a bare alias token
    s = s.replace(/[?!.,;:]+$/g, '');
    s = s.trim();
    return s;
}
export function formatAliasWarning(alias, canonical) {
    if (canonical === 'omc-release') {
        return `Alias "${alias}" is deprecated → use "omc release" (maintainer-only). Run "omc release --help" for the canonical path.`;
    }
    return `Alias "${alias}" is deprecated → use "${canonical}" (Tier-0). Run "/${canonical} ..." next time.`;
}
export function resolveWorkflowAlias(rawInput) {
    const normalized = normalizeWorkflowInput(rawInput);
    const enabled = isResolverEnabled();
    // Fast path: resolver disabled → legacy behavior (no alias routing)
    if (!enabled) {
        const canon = (CANONICAL_SET.has(normalized) ? normalized : normalized);
        const tier0 = TIER0_WORKFLOWS.includes(normalized) ? normalized : null;
        return {
            input: rawInput,
            normalized,
            canonical: canon,
            tier0,
            isAlias: false,
            isCanonical: CANONICAL_SET.has(normalized),
            isRelease: false,
            warning: null,
            mapping: null,
            enabled: false,
        };
    }
    if (!normalized) {
        return {
            input: rawInput,
            normalized,
            canonical: '',
            tier0: null,
            isAlias: false,
            isCanonical: false,
            isRelease: false,
            warning: null,
            mapping: null,
            enabled: true,
        };
    }
    const entry = aliasLookup.get(normalized);
    if (entry) {
        const _isAlias = entry.canonical !== entry.alias.toLowerCase() || !CANONICAL_SET.has(normalized);
        // canonical entries that are themselves Tier-0 (e.g. verify) are not aliases even if present in registry
        const trulyAlias = entry.alias.toLowerCase() !== entry.canonical.toLowerCase() || !CANONICAL_SET.has(normalized);
        // For 'verify' canonical entry we still treat as non-alias (isAlias false) to avoid warning on canonical use
        if (entry.alias.toLowerCase() === entry.canonical.toLowerCase() && CANONICAL_SET.has(normalized)) {
            return {
                input: rawInput,
                normalized,
                canonical: entry.canonical,
                tier0: (entry.tier0 ?? null),
                isAlias: false,
                isCanonical: true,
                isRelease: entry.canonical === 'omc-release',
                warning: null,
                mapping: null,
                enabled: true,
            };
        }
        const warn = trulyAlias ? formatAliasWarning(entry.alias, entry.canonical) : null;
        return {
            input: rawInput,
            normalized,
            canonical: entry.canonical,
            tier0: (entry.tier0 ?? null),
            isAlias: trulyAlias,
            isCanonical: !trulyAlias,
            isRelease: entry.canonical === 'omc-release',
            warning: warn,
            mapping: { alias: entry.alias, canonical: entry.canonical },
            enabled: true,
        };
    }
    // Not in alias registry: if it's a Tier-0 canonical, no alias
    if (CANONICAL_SET.has(normalized)) {
        return {
            input: rawInput,
            normalized,
            canonical: normalized,
            tier0: normalized,
            isAlias: false,
            isCanonical: true,
            isRelease: false,
            warning: null,
            mapping: null,
            enabled: true,
        };
    }
    // Unknown token: pass-through (no warning)
    return {
        input: rawInput,
        normalized,
        canonical: normalized,
        tier0: null,
        isAlias: false,
        isCanonical: false,
        isRelease: false,
        warning: null,
        mapping: null,
        enabled: true,
    };
}
export function resolveWorkflowAliasViaRegistry(rawInput, lookup) {
    const normalized = normalizeWorkflowInput(rawInput);
    const enabled = isResolverEnabled();
    if (!enabled) {
        const tier0 = TIER0_WORKFLOWS.includes(normalized) ? normalized : null;
        return {
            input: rawInput,
            normalized,
            canonical: normalized,
            tier0,
            isAlias: false,
            isCanonical: CANONICAL_SET.has(normalized),
            isRelease: false,
            warning: null,
            mapping: null,
            enabled: false,
        };
    }
    const entry = lookup(normalized) ?? aliasLookup.get(normalized);
    if (entry) {
        const isAlias = entry.alias.toLowerCase() !== entry.canonical.toLowerCase() || !CANONICAL_SET.has(normalized);
        if (entry.alias.toLowerCase() === entry.canonical.toLowerCase() && CANONICAL_SET.has(normalized)) {
            return {
                input: rawInput,
                normalized,
                canonical: entry.canonical,
                tier0: (entry.tier0 ?? null),
                isAlias: false,
                isCanonical: true,
                isRelease: entry.canonical === 'omc-release',
                warning: null,
                mapping: null,
                enabled: true,
            };
        }
        return {
            input: rawInput,
            normalized,
            canonical: entry.canonical,
            tier0: (entry.tier0 ?? null),
            isAlias: isAlias,
            isCanonical: !isAlias,
            isRelease: entry.canonical === 'omc-release',
            warning: isAlias ? formatAliasWarning(entry.alias, entry.canonical) : null,
            mapping: { alias: entry.alias, canonical: entry.canonical },
            enabled: true,
        };
    }
    if (CANONICAL_SET.has(normalized)) {
        return {
            input: rawInput,
            normalized,
            canonical: normalized,
            tier0: normalized,
            isAlias: false,
            isCanonical: true,
            isRelease: false,
            warning: null,
            mapping: null,
            enabled: true,
        };
    }
    return {
        input: rawInput,
        normalized,
        canonical: normalized,
        tier0: null,
        isAlias: false,
        isCanonical: false,
        isRelease: false,
        warning: null,
        mapping: null,
        enabled: true,
    };
}
// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------
export function getAliasMapping() {
    return ALIAS_REGISTRY
        .filter((e) => e.alias.toLowerCase() !== e.canonical.toLowerCase() || !CANONICAL_SET.has(e.alias.toLowerCase()))
        .map((e) => ({
        alias: e.alias,
        canonical: e.canonical,
        tier0: e.tier0 ?? null,
        warning: formatAliasWarning(e.alias, e.canonical),
        owner: e.owner,
        removalMilestone: e.removalMilestone,
    }));
}
export function getDiagnostics() {
    return {
        tier0: TIER0_WORKFLOWS,
        aliases: getAliasMapping(),
        resolverEnabled: isResolverEnabled(),
        warningOptOut: isWarningOptedOut(),
        planHead: '0a91273e61dbbd47eb0af4c02844409251e08398',
    };
}
// ---------------------------------------------------------------------------
// Warning dedupe — one concise warning per alias per session
// ---------------------------------------------------------------------------
function aliasWarningsPath(sessionId, worktreeRoot) {
    const root = getOmcRoot(worktreeRoot ?? resolveToWorktreeRoot());
    if (sessionId) {
        // Validate sessionId loosely — reuse existing validation if available
        const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
        return join(root, 'state', 'sessions', safe, 'alias-warnings.json');
    }
    return join(root, 'state', 'alias-warnings.json');
}
function readWarnings(sessionId, worktreeRoot) {
    const p = aliasWarningsPath(sessionId, worktreeRoot);
    try {
        if (!existsSync(p))
            return {};
        const raw = readFileSync(p, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
            return parsed;
        return {};
    }
    catch {
        return {};
    }
}
function writeWarnings(state, sessionId, worktreeRoot) {
    const p = aliasWarningsPath(sessionId, worktreeRoot);
    try {
        mkdirSync(join(p, '..'), { recursive: true });
        writeFileSync(p, JSON.stringify(state, null, 2));
    }
    catch {
        // best-effort
    }
}
export function shouldEmitWarning(alias, sessionId, worktreeRoot) {
    if (isWarningOptedOut())
        return false;
    const normalized = normalizeWorkflowInput(alias);
    if (!normalized)
        return false;
    const state = readWarnings(sessionId, worktreeRoot);
    return !(normalized in state);
}
export function markWarningEmitted(alias, sessionId, worktreeRoot) {
    const normalized = normalizeWorkflowInput(alias);
    if (!normalized)
        return;
    const state = readWarnings(sessionId, worktreeRoot);
    if (normalized in state)
        return;
    state[normalized] = new Date().toISOString();
    writeWarnings(state, sessionId, worktreeRoot);
}
// Returns warning string if it should be emitted (and marks it), else null
export function maybeGetAliasWarning(resolution, sessionId, worktreeRoot) {
    if (!resolution.isAlias || !resolution.warning)
        return null;
    if (isWarningOptedOut())
        return null;
    if (!isResolverEnabled())
        return null;
    if (!shouldEmitWarning(resolution.normalized, sessionId, worktreeRoot))
        return null;
    markWarningEmitted(resolution.normalized, sessionId, worktreeRoot);
    // Also record telemetry/receipt even when warning is suppressed later — this call records the warning event
    return resolution.warning;
}
function telemetryPath(worktreeRoot) {
    const root = getOmcRoot(worktreeRoot ?? resolveToWorktreeRoot());
    return join(root, 'state', 'alias-telemetry.jsonl');
}
function receiptsPath(worktreeRoot) {
    const root = getOmcRoot(worktreeRoot ?? resolveToWorktreeRoot());
    return join(root, 'state', 'alias-receipts.json');
}
function readReceipts(worktreeRoot) {
    const p = receiptsPath(worktreeRoot);
    try {
        if (!existsSync(p)) {
            return { version: 1, planHead: '0a91273e61dbbd47eb0af4c02844409251e08398', generatedAt: new Date().toISOString(), totals: { aliasUses: 0, canonicalUses: 0 }, byAlias: {}, byCanonical: {}, releaseUses: 0 };
        }
        const raw = readFileSync(p, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object')
            return parsed;
        return { version: 1, planHead: '0a91273e61dbbd47eb0af4c02844409251e08398', generatedAt: new Date().toISOString(), totals: { aliasUses: 0, canonicalUses: 0 }, byAlias: {}, byCanonical: {}, releaseUses: 0 };
    }
    catch {
        return { version: 1, planHead: '0a91273e61dbbd47eb0af4c02844409251e08398', generatedAt: new Date().toISOString(), totals: { aliasUses: 0, canonicalUses: 0 }, byAlias: {}, byCanonical: {}, releaseUses: 0 };
    }
}
function writeReceipts(receipts, worktreeRoot) {
    const p = receiptsPath(worktreeRoot);
    try {
        mkdirSync(join(p, '..'), { recursive: true });
        receipts.generatedAt = new Date().toISOString();
        writeFileSync(p, JSON.stringify(receipts, null, 2));
    }
    catch {
        // best-effort
    }
}
export function recordAliasTelemetry(event, worktreeRoot) {
    const ts = event.timestamp ?? new Date().toISOString();
    const full = { ...event, timestamp: ts };
    // Append telemetry jsonl (diagnostics retain full mapping)
    try {
        const p = telemetryPath(worktreeRoot);
        mkdirSync(join(p, '..'), { recursive: true });
        appendFileSync(p, JSON.stringify(full) + '\n');
    }
    catch {
        // best-effort
    }
    // Update receipts
    try {
        const receipts = readReceipts(worktreeRoot);
        if (full.canonical !== full.normalized || aliasLookup.has(full.normalized)) {
            // Determine if this use was via alias (resolution.isAlias) — here we infer from aliasLookup
            const entry = aliasLookup.get(full.normalized);
            const isAliasUse = !!entry && entry.alias.toLowerCase() !== entry.canonical.toLowerCase();
            if (isAliasUse) {
                receipts.totals.aliasUses += 1;
                const key = full.normalized;
                const prev = receipts.byAlias[key];
                receipts.byAlias[key] = { count: (prev?.count ?? 0) + 1, canonical: full.canonical, lastSeen: ts };
                receipts.byCanonical[full.canonical] = (receipts.byCanonical[full.canonical] ?? 0) + 1;
                if (full.release)
                    receipts.releaseUses += 1;
            }
            else {
                // Canonical use
                receipts.totals.canonicalUses += 1;
                receipts.byCanonical[full.canonical] = (receipts.byCanonical[full.canonical] ?? 0) + 1;
            }
        }
        else {
            // Unknown token — still count as canonical-ish
            receipts.totals.canonicalUses += 1;
        }
        writeReceipts(receipts, worktreeRoot);
    }
    catch {
        // best-effort
    }
}
export function readTelemetryTail(limit = 100, worktreeRoot) {
    const p = telemetryPath(worktreeRoot);
    try {
        if (!existsSync(p))
            return [];
        const raw = readFileSync(p, 'utf-8');
        const lines = raw.split('\n').filter((l) => l.trim().length > 0);
        const tail = lines.slice(-limit);
        return tail.map((l) => {
            try {
                return JSON.parse(l);
            }
            catch {
                return null;
            }
        }).filter(Boolean);
    }
    catch {
        return [];
    }
}
export function readUsageReceipts(worktreeRoot) {
    return readReceipts(worktreeRoot);
}
export function clearAliasTelemetryForTests(worktreeRoot) {
    try {
        const tp = telemetryPath(worktreeRoot);
        if (existsSync(tp))
            writeFileSync(tp, '');
    }
    catch {
        // ignore
    }
    try {
        const rp = receiptsPath(worktreeRoot);
        if (existsSync(rp))
            writeFileSync(rp, JSON.stringify({ version: 1, planHead: '0a91273e61dbbd47eb0af4c02844409251e08398', generatedAt: new Date().toISOString(), totals: { aliasUses: 0, canonicalUses: 0 }, byAlias: {}, byCanonical: {}, releaseUses: 0 }, null, 2));
    }
    catch {
        // ignore
    }
}
export function clearAliasWarningsForTests(sessionId, worktreeRoot) {
    const p = aliasWarningsPath(sessionId, worktreeRoot);
    try {
        if (existsSync(p))
            writeFileSync(p, JSON.stringify({}, null, 2));
    }
    catch {
        // ignore
    }
}
// ---------------------------------------------------------------------------
// Hook integration helper (narrow seam for bridge/keyword-detector)
// ---------------------------------------------------------------------------
/**
 * Aliases that are routed but never shown a warning. `release`: no `omc release` command exists (src/cli has none), so the
 * warning would name a command the user cannot run. `psm`: the owner keeps the short name (registry: "retained by owner
 * direction"). The resolution still carries the text; only the warning the user sees is dropped here.
 */
const UNWARNED_ALIASES = new Set(['psm', 'release']);
export function resolveWorkflowInputWithWarning(rawInput, sessionId, worktreeRoot, lookup) {
    const res = lookup ? resolveWorkflowAliasViaRegistry(rawInput, lookup) : resolveWorkflowAlias(rawInput);
    // Resolver off (OMC_ALIAS_RESOLVER_ENABLED=0): nothing is warned, counted or written.
    if (!res.enabled)
        return { ...res, warningToEmit: null };
    if (res.isAlias) {
        const warningToEmit = res.warning && !UNWARNED_ALIASES.has(res.normalized)
            ? maybeGetAliasWarning(res, sessionId, worktreeRoot)
            : null;
        // Telemetry counts every alias use, shown warning or not
        recordAliasTelemetry({
            alias: res.input,
            normalized: res.normalized,
            canonical: res.canonical,
            tier0: res.tier0,
            sessionId,
            warned: warningToEmit !== null,
            release: res.isRelease,
        }, worktreeRoot);
        return { ...res, warningToEmit };
    }
    // Record canonical usage for receipts (helps retirement 95% calc)
    if (res.isCanonical && res.canonical) {
        recordAliasTelemetry({
            alias: res.input,
            normalized: res.normalized,
            canonical: res.canonical,
            tier0: res.tier0,
            sessionId,
            warned: false,
            release: false,
        }, worktreeRoot);
    }
    return { ...res, warningToEmit: null };
}
