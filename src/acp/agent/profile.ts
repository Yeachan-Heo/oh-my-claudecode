/**
 * The session settings of a model profile, for `omc acp agent --profile <name>`. A field the profile does not set
 * keeps the default of the session.
 */
import { getAgentDefinitions } from '../../agents/definitions.js';
import { modelProfileProblem } from '../../config/model-profiles.js';
import type { PluginConfig, ProfilePermissionMode } from '../../shared/types.js';
import { AcpError } from '../jsonrpc.js';

export interface SessionProfile {
  /** Model of the session: the profile's `main`. */
  readonly model?: string;
  readonly permissionMode?: ProfilePermissionMode;
  /** Prompt of the role agent, added to the system prompt of the session. */
  readonly rolePrompt?: string;
}

export function resolveSessionProfile(config: PluginConfig, name: string): SessionProfile {
  const profile = config.modelProfiles?.[name];
  if (profile === undefined) {
    const known = Object.keys(config.modelProfiles ?? {}).join(', ') || 'none defined';
    throw new AcpError('ACP_PROFILE_UNKNOWN', `no model profile named "${name}" (defined: ${known})`);
  }
  const problem = modelProfileProblem(name, profile);
  if (problem !== undefined) throw new AcpError('ACP_PROFILE_INVALID', problem);
  let rolePrompt: string | undefined;
  if (profile.role !== undefined) {
    const agent = getAgentDefinitions({ config })[profile.role];
    if (agent === undefined) {
      throw new AcpError('ACP_PROFILE_INVALID', `modelProfiles.${name}.role "${profile.role}" is not an OMC agent`);
    }
    rolePrompt = agent.prompt;
  }
  return {
    ...(profile.main !== undefined ? { model: profile.main } : {}),
    ...(profile.permissionMode !== undefined ? { permissionMode: profile.permissionMode } : {}),
    ...(rolePrompt !== undefined ? { rolePrompt } : {}),
  };
}
