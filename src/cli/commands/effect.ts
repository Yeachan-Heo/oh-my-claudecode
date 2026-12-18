/**
 * `omc effect resolve <effect_id> --accepted|--rejected`: the owner records the decision for an effect the provider did
 * not confirm. Only a terminal can settle it, so the command refuses anything but an interactive terminal.
 */

import { resolveEffectByOwner } from '../../features/effect-journal/commit.js';

export interface EffectResolveOptions {
  stateDir: string;
  stdinIsTTY: boolean;
}

export function effectResolveCommand(args: string[], options: EffectResolveOptions): { exitCode: number; message: string } {
  const usage = 'usage: omc effect resolve <effect_id> --accepted|--rejected';
  const flags = args.filter((arg) => arg === '--accepted' || arg === '--rejected');
  const ids = args.filter((arg) => !arg.startsWith('--'));
  if (ids.length !== 1 || flags.length !== 1 || args.length !== ids.length + flags.length) {
    return { exitCode: 1, message: usage };
  }
  const decision = flags[0] === '--accepted' ? 'accepted' : 'rejected';
  const outcome = resolveEffectByOwner({ stateDir: options.stateDir, effectId: ids[0], decision, stdinIsTTY: options.stdinIsTTY });
  if (!outcome.ok) return { exitCode: 1, message: `${outcome.error}: ${outcome.message}` };
  return { exitCode: 0, message: `effect ${ids[0]} settled as ${decision}` };
}
