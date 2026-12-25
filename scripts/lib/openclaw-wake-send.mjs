// Detached OpenClaw sender. scripts/lib/openclaw-wake.mjs starts it after the hook has answered and writes one JSON object
// { event, context } to stdin. It loads the built wake function (dist/openclaw/hook-wake.js) and sends the event. Its stdout
// is ignored; stderr is ignored unless OMC_OPENCLAW_DEBUG=1, when a failed import is written there.
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf-8');
}

async function main() {
  const { event, context } = JSON.parse(await readStdin());
  const { wakeOpenClawForHook } = await import(new URL('../../dist/openclaw/hook-wake.js', import.meta.url).href);
  wakeOpenClawForHook(event, context);
}

main().catch((error) => {
  if (process.env.OMC_OPENCLAW_DEBUG === '1') process.stderr.write(`openclaw wake failed: ${error?.message ?? error}\n`);
});
