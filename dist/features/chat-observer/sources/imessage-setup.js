import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { dedicatedLines } from './imessage-cloud.js';
/** The connection file: `~/.omc/observer/imessage/config.json`. */
export function imessageConfigPath() {
    return join(homedir(), '.omc', 'observer', 'imessage', 'config.json');
}
export function readImessageConfig(file) {
    if (!existsSync(file))
        return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const field = (key) => (typeof parsed[key] === 'string' ? parsed[key] : undefined);
    return { projectId: field('projectId'), projectSecret: field('projectSecret'), address: field('address'), token: field('token') };
}
export async function runImessageSetup(input) {
    const { env, flags } = input;
    const projectId = flags.projectId || env.PHOTON_PROJECT_ID || '';
    const projectSecret = env.PHOTON_PROJECT_SECRET || '';
    const address = flags.address || env.PHOTON_IMESSAGE_ADDRESS || '';
    const token = env.PHOTON_IMESSAGE_TOKEN || '';
    const project = projectId && projectSecret ? { projectId, projectSecret } : null;
    const line = address && token ? { address, token } : null;
    const missing = [];
    try {
        await input.loadSdk();
    }
    catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        missing.push(`the Photon iMessage SDK (npm package @photon-ai/advanced-imessage): ${reason}`);
    }
    if (!project && !line) {
        missing.push('PHOTON_PROJECT_ID and PHOTON_PROJECT_SECRET, or PHOTON_IMESSAGE_ADDRESS and PHOTON_IMESSAGE_TOKEN');
    }
    if (missing.length > 0) {
        input.error(`Setup needs: ${missing.join('; ')}.`);
        return { code: 1, missing };
    }
    let config;
    if (project) {
        const credentials = project;
        try {
            const lines = await dedicatedLines(credentials, { fetch: input.fetch });
            if (lines.length === 0) {
                input.error('Your Photon project has no dedicated iMessage line yet. Add one on the Photon dashboard, then run setup again.');
                return { code: 1, missing: [] };
            }
            input.log(lines.length === 1 ? 'Your Photon line:' : 'Your Photon lines:');
            for (const configured of lines)
                input.log(`  ${configured.label ?? configured.address}`);
        }
        catch (error) {
            input.error(error instanceof Error ? error.message : String(error));
            return { code: 1, missing: [] };
        }
        config = { projectId: project.projectId, projectSecret: project.projectSecret };
    }
    else {
        config = { address: line.address, token: line.token };
    }
    mkdirSync(dirname(input.configPath), { recursive: true });
    writeFileSync(input.configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    chmodSync(input.configPath, 0o600);
    input.log(`Saved the iMessage connection to ${input.configPath}.`);
    return { code: 0, missing: [] };
}
