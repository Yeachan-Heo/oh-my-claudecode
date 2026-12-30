/**
 * `omc adapt <target> <op>`: read-only evidence about the adapter targets (herdr,
 * openclaw). Every op only reads; nothing is written.
 *
 * Each capability names its owner: `omc-owned` (OMC writes and reads it),
 * `shared-contract` (the target's documented protocol) or `target-observed`
 * (seen in the target's environment; not confirmed by the target itself).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { herdrInPane, herdrSeqPath, readAuthorities, resolveTrustedHerdrBin, } from '../../../scripts/lib/herdr-bridge.mjs';
import { loadOpenClawConfigFile } from '../../openclaw/config.js';
import { getGitTopLevel, getOmcRoot, getWorktreeRoot } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
export const ADAPT_TARGETS = ['herdr', 'openclaw'];
export const ADAPT_OPS = ['probe', 'status', 'envelope', 'doctor'];
const ENVELOPE_SCHEMA = 'omc.adapt.envelope.v1';
const CAPABILITIES = {
    herdr: [
        { name: 'pane-environment', owner: 'target-observed', note: 'HERDR_ENV, HERDR_PANE_ID, HERDR_SOCKET_PATH and HERDR_BIN_PATH are exported into pane processes' },
        { name: 'report-agent', owner: 'shared-contract', note: 'pane.report_agent on the socket, pane report-agent on the CLI' },
        { name: 'release-agent', owner: 'shared-contract', note: 'pane.release_agent on the socket, pane release-agent on the CLI' },
        { name: 'seq-store', owner: 'omc-owned', note: 'adapters/herdr/seq/omc-runtime.json under the OMC state root' },
        { name: 'authority-record', owner: 'omc-owned', note: 'adapters/herdr/authority/<pane>.json, one per pane; cleared when its owner is gone' },
        { name: 'team-rollup', owner: 'omc-owned', note: 'team workers rolled up into one pane state' },
    ],
    openclaw: [
        { name: 'gate', owner: 'omc-owned', note: 'OMC_OPENCLAW=1 turns the OpenClaw hooks on' },
        { name: 'config-file', owner: 'omc-owned', note: 'OMC_OPENCLAW_CONFIG, or omc_config.openclaw.json in the Claude config dir' },
        { name: 'gateway-delivery', owner: 'target-observed', note: 'not confirmed on the OpenClaw side' },
    ],
};
function herdrReport(env, stateRoot) {
    const socketPath = env.HERDR_SOCKET_PATH?.trim() || null;
    const binPath = env.HERDR_BIN_PATH?.trim() || null;
    const seqFile = herdrSeqPath(stateRoot);
    let seq = null;
    try {
        seq = JSON.parse(readFileSync(seqFile, 'utf8')).seq ?? null;
    }
    catch {
        seq = null;
    }
    return {
        target: 'herdr',
        gate: env.OMC_HERDR_BRIDGE === '1' ? 'on' : 'off',
        env: {
            inPane: herdrInPane(env),
            paneId: env.HERDR_PANE_ID ?? null,
            socketPath,
            binPath,
            binTrusted: resolveTrustedHerdrBin(binPath) !== null,
        },
        seq,
        authority: readAuthorities(stateRoot),
        capabilities: CAPABILITIES.herdr,
    };
}
function openclawReport(env) {
    // Same path rule as src/openclaw/config.ts: the value is used as given, not trimmed.
    const configPath = env.OMC_OPENCLAW_CONFIG || join(getClaudeConfigDir(), 'omc_config.openclaw.json');
    return {
        target: 'openclaw',
        gate: env.OMC_OPENCLAW === '1' ? 'on' : 'off',
        configPath,
        configPresent: existsSync(configPath),
        configValid: loadOpenClawConfigFile(configPath) !== null,
        capabilities: CAPABILITIES.openclaw,
    };
}
function reportFor(target, env, stateRoot) {
    return target === 'herdr' ? herdrReport(env, stateRoot) : openclawReport(env);
}
function doctorChecks(target, report, stateRoot) {
    if (target === 'herdr') {
        const env = report.env;
        const transport = env.socketPath !== null && existsSync(env.socketPath);
        return [
            { name: 'in-pane', ok: env.inPane, detail: 'HERDR_ENV=1 and a well-formed HERDR_PANE_ID' },
            { name: 'gate', ok: report.gate === 'on', detail: 'OMC_HERDR_BRIDGE=1' },
            { name: 'transport', ok: transport || env.binTrusted, detail: 'HERDR_SOCKET_PATH exists, or HERDR_BIN_PATH is an absolute file' },
            { name: 'state-root', ok: existsSync(stateRoot), detail: stateRoot },
        ];
    }
    return [
        { name: 'gate', ok: report.gate === 'on', detail: 'OMC_OPENCLAW=1' },
        { name: 'config', ok: report.configValid === true, detail: `${String(report.configPath)}: valid JSON with enabled true, gateways and hooks` },
    ];
}
function printValue(value, json) {
    if (json) {
        console.log(JSON.stringify(value, null, 2));
        return;
    }
    for (const [key, field] of Object.entries(value)) {
        console.log(`${key}: ${typeof field === 'object' && field !== null ? JSON.stringify(field) : String(field)}`);
    }
}
/**
 * The state root the herdr bridge writes to for a directory: the same choice as resolveDistStateRoot in scripts/lib/state-root.mjs,
 * the git top level under OMC_STATE_DIR and the worktree root otherwise, so a subdirectory reads the root the bridge wrote.
 */
function stateRootFor(directory) {
    const worktree = (process.env.OMC_STATE_DIR ? getGitTopLevel(directory) : getWorktreeRoot(directory)) ?? directory;
    return getOmcRoot(worktree);
}
/**
 * Run one `omc adapt` op. Returns the process exit code: 0 for a report, 2 when OMC_ADAPT is not 1 (nothing is read), and
 * 2 for an unknown target or op. Output goes to stdout as JSON with --json.
 */
export async function adaptCommand(target, op, options = {}) {
    if (process.env.OMC_ADAPT !== '1') {
        console.error('omc adapt is off: set OMC_ADAPT=1 to read the adapter evidence.');
        return 2;
    }
    if (!ADAPT_TARGETS.includes(target)) {
        console.error(`Unknown adapt target '${target}'. Use one of: ${ADAPT_TARGETS.join(', ')}.`);
        return 2;
    }
    if (!ADAPT_OPS.includes(op)) {
        console.error(`Unknown adapt op '${op}'. Use one of: ${ADAPT_OPS.join(', ')}.`);
        return 2;
    }
    const adaptTarget = target;
    const stateRoot = stateRootFor(options.cwd ?? process.cwd());
    const report = reportFor(adaptTarget, process.env, stateRoot);
    const { capabilities, ...summary } = report;
    switch (op) {
        case 'probe':
            printValue(summary, options.json);
            return 0;
        case 'status':
            printValue(report, options.json);
            return 0;
        case 'envelope':
            printValue({ schema: ENVELOPE_SCHEMA, target: adaptTarget, capabilities }, options.json);
            return 0;
        case 'doctor':
            printValue({ target: adaptTarget, checks: doctorChecks(adaptTarget, report, stateRoot) }, options.json);
            return 0;
    }
}
