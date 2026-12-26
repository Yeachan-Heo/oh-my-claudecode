/* global console, process */
/**
 * Owner probe for the githubIdentity profile: shows which account a pat or oauth profile acts as, and the permissions it
 * has on one repository. It makes two read-only gh calls and never prints a token. It needs a real account, so CI never
 * runs it; the owner runs it on a machine with the profile set up.
 *
 *   OMC_GITHUB_BOT_TOKEN=<token> node scripts/probe-github-identity.mjs <profileId> [owner/name]
 *
 * An oauth profile needs no token: run `gh auth login` with GH_CONFIG_DIR set to the profile directory first. An
 * app-installation profile mints its token inside the tools, so this probe does not cover it.
 */

import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const [profileId, repo] = process.argv.slice(2);
if (!profileId) {
  console.error('usage: probe-github-identity.mjs <profileId> [owner/name]');
  process.exit(2);
}

const configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
const env = { ...process.env };
for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN']) {
  delete env[name];
}
env.GH_CONFIG_DIR = join(configDir, '.omc', 'gh', profileId);
if (process.env.OMC_GITHUB_BOT_TOKEN) env.GH_TOKEN = process.env.OMC_GITHUB_BOT_TOKEN;
// A pat or oauth profile reads only github.com, whatever the caller's GH_HOST says.
env.GH_HOST = 'github.com';

const gh = (args) => execFileSync('gh', args, { env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });

const login = JSON.parse(gh(['api', 'user'])).login;
console.log(`profile ${profileId} acts as: ${login}`);

if (repo) {
  const info = JSON.parse(gh(['api', `repos/${repo}`]));
  console.log(`repository ${info.full_name}: permissions ${JSON.stringify(info.permissions ?? null)}`);
}
