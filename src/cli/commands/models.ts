/**
 * `omc models discover [codex] [--json]`: asks the local codex app-server which models it lists and whether the
 * codex account is signed in, then compares the codex model that OMC would use. It sends no model request.
 *
 * Exit code 0 reports every outcome, including a missing CLI or a sign-in gap. Exit code 2 is a usage error.
 */

import { loadConfig } from '../../config/loader.js';
import { BUILTIN_EXTERNAL_MODEL_DEFAULTS } from '../../config/models.js';
import { codexModelListed, discoverCodexModels, type CodexModelDiscovery } from '../../lib/codex-model-discovery.js';
import type { PluginConfig } from '../../shared/types.js';
import { resolveDefaultWorkerModel } from '../../team/model-contract.js';

export const MODELS_USAGE = 'Usage: omc models discover [codex] [--json]';

function codexModel(cfg: PluginConfig): string {
  return resolveDefaultWorkerModel('codex', process.env, cfg.externalModels?.defaults) ?? BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel;
}

function listedText(listed: boolean | null): string {
  if (listed === true) return 'listed';
  if (listed === false) return 'not listed';
  return 'unknown';
}

export async function modelsCommand(args: string[]): Promise<number> {
  const json = args.includes('--json');
  const positional = args.filter((arg) => arg !== '--json');
  if (positional[0] !== 'discover' || positional.length > 2 || (positional[1] !== undefined && positional[1] !== 'codex')) {
    console.error(MODELS_USAGE);
    return 2;
  }

  let cfg: PluginConfig;
  try {
    cfg = loadConfig();
  } catch (err) {
    console.error(`[OMC] Failed to load config: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const model = codexModel(cfg);
  const discovery = await discoverCodexModels();
  const listed = codexModelListed(discovery, model);
  if (json) {
    console.log(JSON.stringify({ provider: 'codex', model, modelListed: listed, ...discovery }, null, 2));
    return 0;
  }

  console.log(`codex models (entitlement ${discovery.entitlement}: the list does not prove this account may use a model)`);
  for (const entry of discovery.models) {
    console.log(`  ${entry.id}${entry.hint ? ' (offline default, not checked)' : ''}`);
  }
  const reason = discovery.reason ? `: ${discovery.message ?? discovery.reason}` : '';
  console.log(`model ${model}: ${listedText(listed)}${reason}`);
  return 0;
}

/**
 * Warnings for `omc config --validate` when OMC_CODEX_DISCOVERY=1: the codex model is missing from the account's list,
 * or no list could be read. Warnings only; the config is not rejected.
 */
export async function codexDiscoveryWarnings(cfg: PluginConfig): Promise<string[]> {
  const model = codexModel(cfg);
  const discovery: CodexModelDiscovery = await discoverCodexModels();
  if (discovery.reason !== undefined) {
    return [`codex model list unavailable (${discovery.reason}): ${discovery.message ?? ''}`.trimEnd()];
  }
  if (codexModelListed(discovery, model) === false) {
    return [`codex model ${model} is not in the list from codex app-server (run omc models discover codex)`];
  }
  return [];
}
