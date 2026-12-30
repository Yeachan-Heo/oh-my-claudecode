/**
 * The session settings of a model profile, for `omc acp agent --profile <name>`. A field the profile does not set
 * keeps the default of the session.
 */
import { getAgentDefinitions } from '../../agents/definitions.js';
import { modelProfileProblem } from '../../config/model-profiles.js';
import { AcpError } from '../jsonrpc.js';
export function resolveSessionProfile(config, name) {
    const profile = config.modelProfiles?.[name];
    if (profile === undefined) {
        const known = Object.keys(config.modelProfiles ?? {}).join(', ') || 'none defined';
        throw new AcpError('ACP_PROFILE_UNKNOWN', `no model profile named "${name}" (defined: ${known})`);
    }
    const problem = modelProfileProblem(name, profile);
    if (problem !== undefined)
        throw new AcpError('ACP_PROFILE_INVALID', problem);
    let rolePrompt;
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
