/* global process, console, fetch, Buffer, URL, AbortSignal */
// Owner probe for the Azure DevOps sync: lists the projects of an organization or server with a real token, to check the connection
// the fakes in the tests stand in for. It calls the real service, so the owner runs it by hand; nothing else runs it.
//   AZURE_DEVOPS_ORG=<org> AZURE_DEVOPS_PAT=<token> node scripts/probe-ado-live.mjs
//   AZURE_DEVOPS_URL=<https://server/collection> AZURE_DEVOPS_PAT=<token> node scripts/probe-ado-live.mjs
// Prints the project names and the HTTP status only; the token is never printed. Exit 0 when the service answered with projects.

const API_VERSION = '7.1';
const org = (process.env.AZURE_DEVOPS_ORG ?? '').trim();
const url = (process.env.AZURE_DEVOPS_URL ?? '').trim().replace(/\/+$/, '');
const pat = (process.env.AZURE_DEVOPS_PAT ?? '').trim();

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!pat) fail('AZURE_DEVOPS_PAT is not set');
const base = url || (org ? `https://dev.azure.com/${org}` : '');
if (!base) fail('set AZURE_DEVOPS_ORG or AZURE_DEVOPS_URL');
const parsed = new URL(base);
if (parsed.protocol !== 'https:') fail('HTTPS required for ADO connections');

const endpoint = `${base}/_apis/projects?api-version=${API_VERSION}`;
const response = await fetch(endpoint, {
  headers: { authorization: `Basic ${Buffer.from(`:${pat}`).toString('base64')}`, accept: 'application/json' },
  signal: AbortSignal.timeout(30000),
});
console.log(`HTTP ${response.status} from ${parsed.origin}`);
if (response.status !== 200) fail(`the service answered HTTP ${response.status}, not 200 with the project list`);
const body = await response.json();
const names = Array.isArray(body?.value) ? body.value.map((project) => project?.name).filter((name) => typeof name === 'string') : [];
console.log(`${names.length} projects: ${names.join(', ')}`);
process.exit(names.length > 0 ? 0 : 1);
