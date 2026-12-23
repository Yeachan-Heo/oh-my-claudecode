#!/usr/bin/env node
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import { readStdin } from './lib/stdin.mjs';

async function main() {
  // Read stdin (timeout-protected, see issue #240/#459)
  const input = await readStdin();

  let data;
  let result = { continue: true, suppressOutput: true };
  try {
    data = JSON.parse(input);
    const { processPermissionRequest } = await import('../dist/hooks/permission-handler/index.js');
    result = await processPermissionRequest(data);
  } catch (error) {
    console.error('[permission-handler] Error:', error.message);
  }
  // Only a request left to the user is reported as blocked. An auto-allowed command carries a decision and nothing waits on the user.
  if (process.env.OMC_HERDR_BRIDGE === '1' && result.hookSpecificOutput?.decision === undefined) {
    await import('./lib/herdr-bridge.mjs').then((m) => m.reportHerdrHook('PermissionRequest', data ?? {}), () => {});
  }
  console.log(JSON.stringify(result));
}

main();
