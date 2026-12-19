/**
 * `omc adapt <target> <op>`: evidence about the adapter targets (herdr,
 * openclaw, hermes). Every op reads only, except `init --write`, which records
 * one manifest under <OMC state root>/adapters/<target>/ and nothing else.
 *
 * Each capability names its owner: `omc-owned` (OMC writes and reads it),
 * `shared-contract` (the target's documented protocol) or `target-observed`
 * (seen in the target's environment; not confirmed by the target itself).
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  herdrBridgeEnabled,
  herdrSeqPath,
  readAuthority,
  resolveTrustedHerdrBin,
} from '../../../scripts/lib/herdr-bridge.mjs';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';

export const ADAPT_TARGETS = ['herdr', 'openclaw', 'hermes'] as const;
export const ADAPT_OPS = ['probe', 'status', 'init', 'envelope', 'doctor'] as const;

export type AdaptTarget = (typeof ADAPT_TARGETS)[number];
export type AdaptOp = (typeof ADAPT_OPS)[number];
export type CapabilityOwner = 'omc-owned' | 'shared-contract' | 'target-observed';

export interface AdaptOptions {
  json?: boolean;
  write?: boolean;
  cwd?: string;
}

interface Capability {
  name: string;
  owner: CapabilityOwner;
  note: string;
}

const ENVELOPE_SCHEMA = 'omc.adapt.envelope.v1';

const CAPABILITIES: Record<AdaptTarget, Capability[]> = {
  herdr: [
    { name: 'pane-environment', owner: 'target-observed', note: 'HERDR_ENV, HERDR_PANE_ID, HERDR_SOCKET_PATH and HERDR_BIN_PATH are exported into pane processes' },
    { name: 'report-agent', owner: 'shared-contract', note: 'pane.report_agent on the socket, pane report-agent on the CLI' },
    { name: 'release-agent', owner: 'shared-contract', note: 'pane.release_agent on the socket, pane release-agent on the CLI' },
    { name: 'seq-store', owner: 'omc-owned', note: 'adapters/herdr/seq/omc-runtime.json under the OMC state root' },
    { name: 'authority-record', owner: 'omc-owned', note: 'adapters/herdr/authority.json; cleared when its owner is gone' },
    { name: 'team-rollup', owner: 'omc-owned', note: 'team workers rolled up into one pane state' },
  ],
  openclaw: [
    { name: 'gate', owner: 'omc-owned', note: 'OMC_OPENCLAW=1 turns the OpenClaw hooks on' },
    { name: 'config-file', owner: 'omc-owned', note: 'OMC_OPENCLAW_CONFIG, or omc_config.openclaw.json in the Claude config dir' },
    { name: 'gateway-delivery', owner: 'target-observed', note: 'not confirmed on the OpenClaw side' },
  ],
  hermes: [
    { name: 'home-directory', owner: 'target-observed', note: 'HERMES_HOME; read only' },
    { name: 'file-list', owner: 'target-observed', note: 'top-level names under HERMES_HOME' },
    { name: 'acp-and-session-store', owner: 'target-observed', note: 'not checked against Hermes code; this version reports presence only' },
  ],
};

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

function herdrReport(env: NodeJS.ProcessEnv, stateRoot: string): Record<string, unknown> {
  const socketPath = env.HERDR_SOCKET_PATH?.trim() || null;
  const binPath = env.HERDR_BIN_PATH?.trim() || null;
  const seqFile = herdrSeqPath(stateRoot);
  let seq: number | null = null;
  try {
    seq = JSON.parse(readFileSync(seqFile, 'utf8')).seq ?? null;
  } catch {
    seq = null;
  }
  return {
    target: 'herdr',
    gate: env.OMC_HERDR_BRIDGE === '1' ? 'on' : 'off',
    env: {
      inPane: herdrBridgeEnabled(env),
      paneId: env.HERDR_PANE_ID ?? null,
      socketPath,
      binPath,
      binTrusted: resolveTrustedHerdrBin(binPath) !== null,
    },
    seq,
    authority: readAuthority(stateRoot),
    capabilities: CAPABILITIES.herdr,
  };
}

function openclawReport(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const configPath = env.OMC_OPENCLAW_CONFIG?.trim() || join(getClaudeConfigDir(), 'omc_config.openclaw.json');
  return {
    target: 'openclaw',
    gate: env.OMC_OPENCLAW === '1' ? 'on' : 'off',
    configPath,
    configPresent: existsSync(configPath),
    capabilities: CAPABILITIES.openclaw,
  };
}

function hermesReport(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const home = env.HERMES_HOME?.trim() || null;
  const present = home !== null && existsSync(home) && statSync(home).isDirectory();
  const entries = home !== null && present ? readdirSync(home).sort().slice(0, 64) : [];
  return {
    target: 'hermes',
    home,
    present,
    entries,
    capabilities: CAPABILITIES.hermes,
  };
}

function reportFor(target: AdaptTarget, env: NodeJS.ProcessEnv, stateRoot: string): Record<string, unknown> {
  if (target === 'herdr') return herdrReport(env, stateRoot);
  if (target === 'openclaw') return openclawReport(env);
  return hermesReport(env);
}

function doctorChecks(target: AdaptTarget, report: Record<string, unknown>, stateRoot: string): Check[] {
  if (target === 'herdr') {
    const env = report.env as { inPane: boolean; socketPath: string | null; binTrusted: boolean };
    const transport = env.socketPath !== null && existsSync(env.socketPath);
    return [
      { name: 'in-pane', ok: env.inPane, detail: 'HERDR_ENV=1 and a well-formed HERDR_PANE_ID' },
      { name: 'gate', ok: report.gate === 'on', detail: 'OMC_HERDR_BRIDGE=1' },
      { name: 'transport', ok: transport || env.binTrusted, detail: 'HERDR_SOCKET_PATH exists, or HERDR_BIN_PATH is an absolute file' },
      { name: 'state-root', ok: existsSync(stateRoot), detail: stateRoot },
    ];
  }
  if (target === 'openclaw') {
    return [
      { name: 'gate', ok: report.gate === 'on', detail: 'OMC_OPENCLAW=1' },
      { name: 'config', ok: report.configPresent === true, detail: String(report.configPath) },
    ];
  }
  return [{ name: 'home', ok: report.present === true, detail: String(report.home ?? 'HERMES_HOME is not set') }];
}

function printValue(value: unknown, json: boolean | undefined): void {
  if (json) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    console.log(`${key}: ${typeof field === 'object' && field !== null ? JSON.stringify(field) : String(field)}`);
  }
}

/**
 * Run one `omc adapt` op. Returns the process exit code: 0 for a report, 2 for
 * an unknown target or op. Output goes to stdout as JSON with --json.
 */
export async function adaptCommand(target: string, op: string, options: AdaptOptions = {}): Promise<number> {
  if (!(ADAPT_TARGETS as readonly string[]).includes(target)) {
    console.error(`Unknown adapt target '${target}'. Use one of: ${ADAPT_TARGETS.join(', ')}.`);
    return 2;
  }
  if (!(ADAPT_OPS as readonly string[]).includes(op)) {
    console.error(`Unknown adapt op '${op}'. Use one of: ${ADAPT_OPS.join(', ')}.`);
    return 2;
  }
  const adaptTarget = target as AdaptTarget;
  const stateRoot = getOmcRoot(options.cwd ?? process.cwd());
  const report = reportFor(adaptTarget, process.env, stateRoot);
  const { capabilities, ...summary } = report;

  switch (op as AdaptOp) {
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
    case 'init': {
      const dir = join(stateRoot, 'adapters', adaptTarget);
      const manifest = { schema: ENVELOPE_SCHEMA, target: adaptTarget, capabilities };
      if (!options.write) {
        printValue({ target: adaptTarget, wouldWrite: join(dir, 'adapter.json'), manifest }, options.json);
        return 0;
      }
      mkdirSync(dir, { recursive: true });
      const file = join(dir, 'adapter.json');
      writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      printValue({ target: adaptTarget, written: file }, options.json);
      return 0;
    }
  }
}
