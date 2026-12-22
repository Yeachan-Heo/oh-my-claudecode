/* global console, process, fetch */
/**
 * Owner probe for the Cloudflare Pages publish. CI does not run it: it needs a Cloudflare account.
 *
 * Export CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (Pages write) and
 * CLOUDFLARE_PAGES_PROJECT_NAME (and OMC_PUBLISH_CREATE_PROJECT=1 when the project is new), then:
 *
 *   node scripts/probe-cloudflare-pages.mjs
 *
 * It publishes a one-page probe site as a new artifact and prints the status and the URL. The probe deployment stays
 * on the project; remove it in the Cloudflare dashboard. The token is never printed.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tsImport } from 'tsx/esm/api';

// The source is loaded through tsx, as the other scripts do. A committed dist/ file would not exist for a new module,
// and the inventory graph would count the import as a dangling edge after `npm run build`.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const loadSource = (file) => tsImport(pathToFileURL(join(REPO_ROOT, 'src', file)).href, import.meta.url);
const { createCloudflarePagesProvider } = await loadSource(join('tools', 'artifact', 'cloudflare-pages.ts'));
const { publishArtifact } = await loadSource(join('tools', 'artifact', 'core.ts'));

const root = mkdtempSync(join(tmpdir(), 'omc-probe-'));
try {
  const dir = join(root, 'site');
  mkdirSync(dir);
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>omc probe</title><p>probe</p>\n');
  writeFileSync(join(dir, 'hello.txt'), 'Hello, World!');
  const provider = createCloudflarePagesProvider({ env: process.env, fetchFn: fetch });
  const id = `omc-probe-${Date.now().toString(36)}`;
  const message = await publishArtifact(
    { dir, provider: provider.id, id, confirm_public: true },
    { root, providers: { [provider.id]: provider } },
  );
  console.log(message);
} finally {
  rmSync(root, { recursive: true, force: true });
}
