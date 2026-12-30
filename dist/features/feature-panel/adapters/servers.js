/**
 * The `mobile` and `gui` adapters of the feature panel: MCP servers that `omc mobile` and `omc gui` add to the OMC MCP registry,
 * which syncs them to the Claude and Codex config. `read` reads those files and starts no program. `apply` runs the command in a
 * child process. The mobile server is always added to the user scope, so the project's .mcp.json is never written.
 */
import { findUnifiedMcpEntryLocations, getUnifiedMcpRegistryEntry } from '../../../installer/mcp-registry.js';
import { defaultSite, failureText, runProgram } from './command.js';
const MOBILE_SERVER = 'mobile';
const DRIVER_SERVER = 'qwen-cua-driver';
/** The mobile MCP server in the user scope: registered in the OMC registry or in the Claude or Codex config. */
export function mobileAdapter(siteOf = defaultSite) {
    return {
        read() {
            try {
                return findUnifiedMcpEntryLocations(MOBILE_SERVER).length > 0 ? { state: 'on' } : { state: 'off' };
            }
            catch {
                return { state: 'custom', note: 'The MCP config cannot be read.' };
            }
        },
        async apply(to, opts) {
            const site = siteOf();
            const action = to === 'on' ? 'enable' : 'disable';
            const command = `omc mobile ${action} --scope user`;
            // The `mobile` command exists only with OMC_MOBILE=1, which the panel writes before this call.
            const outcome = await runProgram([...site.omc, 'mobile', action, '--scope', 'user'], {
                env: { ...opts.env, OMC_MOBILE: '1' },
                cwd: site.cwd,
            });
            if (outcome.status !== 'ok')
                return { ok: false, message: failureText(outcome, command) };
            return to === 'on'
                ? { ok: true, message: 'Added the mobile server in the user scope. Restart Claude Code to load it.' }
                : { ok: true, message: 'Removed the mobile server from the user scope.' };
        },
    };
}
/** The desktop control server. `omc gui install` adds it and refuses unless OMC_COMPUTER is 1. There is no command to remove it. */
export function guiAdapter(siteOf = defaultSite) {
    return {
        read() {
            try {
                if (getUnifiedMcpRegistryEntry(DRIVER_SERVER) === undefined)
                    return { state: 'off' };
            }
            catch {
                return { state: 'custom', note: 'The MCP registry cannot be read.' };
            }
            return process.env.OMC_COMPUTER === '1'
                ? { state: 'on' }
                : { state: 'on', note: 'Turning it off keeps the server entry; remove it by hand to stop the server.' };
        },
        async apply(to, opts) {
            if (to === 'off') {
                return {
                    ok: true,
                    message: `Turned off. The ${DRIVER_SERVER} entry stays in the OMC MCP registry and in the Claude and Codex config; remove it there by hand.`,
                };
            }
            const site = siteOf();
            const command = 'omc gui install';
            const outcome = await runProgram([...site.omc, 'gui', 'install'], { env: { ...opts.env, OMC_COMPUTER: '1' }, cwd: site.cwd });
            if (outcome.status !== 'ok')
                return { ok: false, message: failureText(outcome, command) };
            return { ok: true, message: `Added the ${DRIVER_SERVER} server. Restart Claude Code to load it.` };
        },
    };
}
