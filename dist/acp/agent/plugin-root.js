/**
 * The OMC plugin directory a session loads: the nearest ancestor of this module that holds
 * .claude-plugin/plugin.json. Without it the session would run without OMC hooks and skills.
 */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpError } from '../jsonrpc.js';
export function omcPluginRoot(from = fileURLToPath(import.meta.url)) {
    for (let dir = resolve(dirname(from));; dir = dirname(dir)) {
        if (existsSync(join(dir, '.claude-plugin', 'plugin.json')))
            return dir;
        if (dirname(dir) === dir)
            break;
    }
    throw new AcpError('ACP_PLUGIN_ROOT_MISSING', 'no OMC plugin directory (.claude-plugin/plugin.json) above the ACP agent');
}
