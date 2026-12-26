/**
 * Shows and switches the features of FEATURE_REGISTRY for `omc features list|enable|disable`. The state of a feature is the
 * value of its switch in the user's settings.json `env`: Claude Code passes that env to every session and hook, so a change
 * applies to the next session, and `list` reads the file again on every call.
 */

import { join } from 'node:path';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { readUserSettingsEnv, writeUserSettingsEnv } from '../whats-new/index.js';
import { FEATURE_REGISTRY } from './registry.js';
import type { FeatureEntry, Switch } from './types.js';

type EnvSwitch = Extract<Switch, { kind: 'env' }>;

/** The env switch of a feature. The CLI switches only `env` switches for now; any other kind throws. */
function envSwitchOf(feature: FeatureEntry): EnvSwitch {
  if (feature.switch.kind !== 'env') throw new Error(`${feature.id}: switch kind ${feature.switch.kind} is not supported yet`);
  return feature.switch;
}

export interface FeatureCommandResult {
  exitCode: number;
  output: string;
}

/** `on` and `off` are the registry values; `not set` leaves the code default; `other` is a value the registry does not know. */
export type FeatureState = 'on' | 'off' | 'not set' | 'other';

export interface FeatureStatus {
  id: string;
  env: string;
  summary: string;
  state: FeatureState;
  /** The raw value in settings.json; undefined when the switch is not set. */
  value: unknown;
}

function statusOf(feature: FeatureEntry, value: unknown): FeatureStatus {
  const sw = envSwitchOf(feature);
  let state: FeatureState;
  if (value === undefined) state = 'not set';
  else if (value === sw.on) state = 'on';
  else if (value === sw.off) state = 'off';
  else state = 'other';
  return { id: feature.id, env: sw.env, summary: feature.summary, state, value };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The state of every registry feature. Throws when settings.json cannot be read. */
export function featureStatuses(): FeatureStatus[] {
  return FEATURE_REGISTRY.map((feature) => statusOf(feature, readUserSettingsEnv(envSwitchOf(feature).env)));
}

export function listFeatures(options: { json?: boolean } = {}): FeatureCommandResult {
  try {
    const statuses = featureStatuses();
    if (options.json) return { exitCode: 0, output: JSON.stringify({ features: statuses }, null, 2) };
    const lines = statuses.map((status) => {
      const state = status.state === 'other' ? `other ${JSON.stringify(status.value)}` : status.state;
      return `${status.id.padEnd(20)} ${state.padEnd(12)} ${status.env.padEnd(26)} ${status.summary}`;
    });
    lines.push(
      '',
      'Turn one on or off with: omc features enable|disable <id>. A change applies to the next Claude Code session.',
      '"not set" leaves the default of the code.',
    );
    return { exitCode: 0, output: lines.join('\n') };
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) };
  }
}

/**
 * Writes the on or off value of one feature into settings.json. A value the registry does not know (for example one the user
 * wrote by hand) is kept unless `force` is set. The file is locked across the read and the write, and it is left as it was
 * when it cannot be read.
 */
export function setFeature(id: string, enabled: boolean, options: { force?: boolean } = {}): FeatureCommandResult {
  const feature = FEATURE_REGISTRY.find((candidate) => candidate.id === id);
  if (!feature) return { exitCode: 2, output: `unknown feature: ${id}; list them with: omc features list` };
  const word = enabled ? 'on' : 'off';
  try {
    const sw = envSwitchOf(feature);
    const target = enabled ? sw.on : sw.off;
    return withFileLockSync(
      lockPathFor(join(getClaudeConfigDir(), 'settings.json')),
      (): FeatureCommandResult => {
        const current = readUserSettingsEnv(sw.env);
        if (current === target) return { exitCode: 0, output: `${id}: already ${word}` };
        const known = current === undefined || current === sw.on || current === sw.off;
        if (!known && options.force !== true) {
          return {
            exitCode: 2,
            output: `${sw.env} is ${JSON.stringify(current)} in settings.json; it was not changed. Run again with --force to replace it.`,
          };
        }
        writeUserSettingsEnv(sw.env, target);
        return { exitCode: 0, output: `${id}: ${word}. A change applies to the next Claude Code session.` };
      },
      { timeoutMs: 5000 },
    );
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) };
  }
}
