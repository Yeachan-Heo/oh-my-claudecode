/* global process, console, Buffer */
// Rebuilds the bundled model catalog snapshot from the models.dev registry:
//   node scripts/provider/build-model-catalog.mjs
// The snapshot is the projection of lib/model-catalog.cjs, written to lib/model-catalog-snapshot.json.
// The build fails when the projection does not fit the snapshot budget.
import { createRequire } from 'node:module';
import { writeFileSync } from 'node:fs';
import { hardenWindowsExeSearch } from '../lib/windows-search.mjs';

hardenWindowsExeSearch();

const require = createRequire(import.meta.url);
const catalog = require('./lib/model-catalog.cjs');

const SNAPSHOT_BUDGET_BYTES = 200 * 1024;

async function main() {
  const { api } = await catalog.downloadModelsDev({ timeoutMs: 60_000 });
  const projected = catalog.trimModelsDevCatalog(api, new Date().toISOString(), catalog.MODELS_DEV_URL);
  const text = `${JSON.stringify(projected)}\n`;
  const bytes = Buffer.byteLength(text);
  if (Object.keys(projected.models).length === 0) throw new Error('the projection has no models');
  if (bytes > SNAPSHOT_BUDGET_BYTES) throw new Error(`the snapshot is ${bytes} bytes, over the ${SNAPSHOT_BUDGET_BYTES} byte budget`);
  writeFileSync(catalog.SNAPSHOT_PATH, text);
  console.log(`wrote ${catalog.SNAPSHOT_PATH}: ${Object.keys(projected.models).length} models, ${bytes} bytes`);
}

main().catch((error) => {
  console.error(`build-model-catalog: ${error.message}`);
  process.exit(1);
});
