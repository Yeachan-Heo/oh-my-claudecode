/**
 * omc_info: one report of the harness state for the model. It shows the OMC version and host, the state paths, the
 * OMC_*, ANTHROPIC_* and CLAUDE_* variables that are set (values of secret-named ones are masked), the tool groups,
 * the built-in surface and the custom tools, the permission mode of the session, the active modes, the hook conflicts
 * and the LSP servers. Opt-in group `info` (OMC_ENABLE_TOOLS=info). Read-only; the text is framed as untrusted output.
 *
 * The registry and the command modules are loaded on call: the registry imports this module through opt-in-tools.ts.
 */
import { readFileSync } from 'fs';
import { basename, join } from 'path';
import { z } from 'zod';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { parseDisabledGroups } from '../mcp/disable-tools.js';
import { getRuntimePackageVersion } from '../lib/version.js';
import { getOmcRoot, resolveSessionStatePaths } from '../lib/worktree-paths.js';
import { getCustomTools } from './custom/state.js';
import { capToolText, frameUntrusted } from './tool-output.js';
const SECTIONS = ['version', 'paths', 'env', 'tools', 'permission', 'modes', 'hooks', 'lsp'];
/** The order of the report: the long lists come last, so the byte cap cuts them and not the hooks or the LSP. */
const REPORT_ORDER = ['version', 'paths', 'permission', 'modes', 'hooks', 'lsp', 'env', 'tools'];
const TITLES = {
    version: 'Version',
    paths: 'Paths',
    env: 'Environment',
    tools: 'Tools',
    permission: 'Permission',
    modes: 'Modes',
    hooks: 'Hooks',
    lsp: 'LSP',
};
/** The byte cap of the whole report, the untrusted frame included. */
const MAX_BYTES = 6000;
/** The file in the session state directory where the PreToolUse hook records the permission mode (scripts/pre-tool-enforcer.mjs). */
const PERMISSION_FILE = 'permission-mode.json';
/** The variables the report lists. */
const SHOWN_ENV = /^(OMC_|ANTHROPIC_|CLAUDE_)/;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|BEARER|HEADER|PRIVATE|WEBHOOK|DSN/i;
const MAX_VALUE_CHARS = 200;
const META = { tool: 'omc_info', source: 'harness state' };
/** The program of a hook command. Leading NAME=value assignments (quoted values included) and the arguments are not shown. */
function hookProgram(command) {
    const rest = command.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)(?:\s+|$))+/, '');
    return basename(rest.split(/\s+/)[0] ?? '');
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
/**
 * The session of this MCP server: CLAUDE_CODE_SESSION_ID, the same source agent_result reads. The server keeps the id it started with,
 * so after /clear the mode shown belongs to that earlier session; the report names the session. Without the variable the session is
 * unknown: the hook records its mode under the host's session_id, which the server cannot otherwise see.
 */
function serverSessionId() {
    const value = process.env.CLAUDE_CODE_SESSION_ID?.trim();
    return value ? value : undefined;
}
function readPermissionMode(sessionId) {
    try {
        const file = resolveSessionStatePaths('permission', sessionId, undefined, { fileName: PERMISSION_FILE }).sessionScoped;
        const record = JSON.parse(readFileSync(file, 'utf8'));
        return typeof record.permission_mode === 'string' ? record.permission_mode : 'unknown';
    }
    catch {
        return 'unknown';
    }
}
/** Each renderer returns the body of one section; the title is added by buildReport. */
const RENDERERS = {
    version: async () => `oh-my-claudecode ${getRuntimePackageVersion()}\nhost: ${process.platform} ${process.arch}, node ${process.version}`,
    paths: async () => {
        const sessionId = serverSessionId();
        let root;
        try {
            root = getOmcRoot();
        }
        catch (error) {
            return `unavailable: ${errorMessage(error)}`;
        }
        return [
            `omc root: ${root}`,
            `state: ${join(root, 'state')}`,
            `session: ${sessionId ?? 'none (CLAUDE_CODE_SESSION_ID is unset)'}`,
        ].join('\n');
    },
    env: async () => {
        const lines = Object.entries(process.env)
            .filter((entry) => SHOWN_ENV.test(entry[0]) && typeof entry[1] === 'string' && entry[1] !== '')
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([name, value]) => {
            if (SECRET_NAME.test(name))
                return `${name}=<set>`;
            // A URL with an @ in it may hold a password with @, ? or # in it, so only its scheme is shown. Any other value
            // shows its query string (often a key) masked, and the rest as it is.
            const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(value);
            const safe = scheme && value.includes('@')
                ? `${scheme[0]}<masked>`
                : value.replace(/^([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)\?[^\s#]*/i, '$1?<masked>');
            const shown = safe.length > MAX_VALUE_CHARS ? `${safe.slice(0, MAX_VALUE_CHARS)}...` : safe;
            return `${name}=${shown}`;
        });
        return lines.length > 0 ? lines.join('\n') : 'none set';
    },
    tools: async () => {
        const [{ buildAllTools }, { collectCapabilitySurface }] = await Promise.all([
            import('../mcp/tool-registry.js'),
            import('../cli/commands/capabilities.js'),
        ]);
        const registered = new Set(buildAllTools(process.env).map((tool) => tool.category));
        const disabled = parseDisabledGroups(process.env.OMC_DISABLE_TOOLS);
        const groups = Object.values(TOOL_CATEGORIES).map((group) => {
            const state = disabled.has(group) ? 'disabled' : registered.has(group) ? 'on' : 'off';
            return `- ${group}: ${state}`;
        });
        const surface = collectCapabilitySurface().tools.map((tool) => tool.name);
        const custom = getCustomTools().map((tool) => tool.name);
        return [
            'Groups (OMC_DISABLE_TOOLS hides a group, OMC_ENABLE_TOOLS adds an opt-in group):',
            ...groups,
            `Built-in surface (${surface.length}): ${surface.join(', ')}`,
            `Custom tools (${custom.length}): ${custom.join(', ') || 'none'}`,
        ].join('\n');
    },
    permission: async () => {
        const sessionId = serverSessionId();
        if (!sessionId)
            return 'permission_mode: unknown (no session id)';
        return `permission_mode: ${readPermissionMode(sessionId)} (session ${sessionId}, the one the MCP server started with)`;
    },
    modes: async () => {
        const { stateListActiveTool } = await import('./state-tools.js');
        const result = await stateListActiveTool.handler({});
        return result.content[0].text;
    },
    hooks: async () => {
        const { checkEnvFlags, checkHookConflicts } = await import('../cli/commands/doctor-conflicts.js');
        const conflicts = checkHookConflicts();
        const flags = checkEnvFlags();
        // Only the program name of each hook is shown: its arguments and assignments may hold values that are not for the model.
        const lines = conflicts.map((hook) => {
            const program = hookProgram(hook.command);
            return `- ${hook.event}: ${hook.isOmc ? 'OMC' : 'other'} hook (${program})`;
        });
        return [
            `hook conflicts: ${conflicts.length}`,
            ...lines,
            `DISABLE_OMC: ${flags.disableOmc}`,
            `OMC_SKIP_HOOKS: ${flags.skipHooks.join(', ') || 'none'}`,
        ].join('\n');
    },
    lsp: async () => {
        if (parseDisabledGroups(process.env.OMC_DISABLE_TOOLS).has(TOOL_CATEGORIES.LSP))
            return 'lsp: disabled';
        const { lspServersTool } = await import('./lsp-tools.js');
        const result = await lspServersTool.handler({});
        return result.content[0].text;
    },
};
async function buildReport(sections) {
    const parts = [];
    for (const section of sections) {
        let body;
        try {
            body = await RENDERERS[section]();
        }
        catch (error) {
            body = `unavailable: ${errorMessage(error)}`;
        }
        parts.push(`## ${TITLES[section]}\n${body}`);
    }
    return parts.join('\n\n');
}
export const omcInfoTool = {
    name: 'omc_info',
    description: 'Reports the harness state: OMC version and host, state paths, environment (secrets masked), tool groups, permission mode, active modes, hook conflicts and LSP servers.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    schema: {
        section: z.enum(SECTIONS).optional().describe('One section, default all.'),
    },
    handler: async (args) => {
        const { section } = args;
        if (section !== undefined && !SECTIONS.includes(section)) {
            return {
                isError: true,
                content: [{ type: 'text', text: `Unknown section ${String(section)}. Use one of: ${SECTIONS.join(', ')}.` }],
            };
        }
        const sections = section === undefined ? REPORT_ORDER : [section];
        const text = await buildReport(sections);
        // The frame counts against the cap: the text is cut first, then framed.
        const frameBytes = Buffer.byteLength(frameUntrusted('', META));
        return { content: [{ type: 'text', text: frameUntrusted(capToolText(text, MAX_BYTES - frameBytes), META) }] };
    },
};
