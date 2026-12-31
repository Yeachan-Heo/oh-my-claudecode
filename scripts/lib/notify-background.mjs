/**
 * Sends one notification from a detached child process. The child loads the built notification module
 * (dist/notifications/index.js) and calls notify(event, payload), so the hook that starts it does not wait for the
 * network. The child's stdio is ignored and the child is unref'd: the hook process can exit while the child runs.
 *
 * The payload travels on the child's stdin, never in its argv, so a secret in it cannot be read from the process list
 * before notify() redacts it. OMC_NOTIFY=0 and an off-record session send nothing; both are checked here, because the
 * built module the child loads does not check them.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { offRecordMarkedSync } from "./off-record-gate.mjs";

/** The longest wait for the child to take the payload on stdin, so a stuck pipe cannot hold the hook. */
const HAND_OVER_MS = 500;

/** The plugin root: CLAUDE_PLUGIN_ROOT, else the directory two levels above scripts/lib. */
function pluginRootDir() {
  return process.env.CLAUDE_PLUGIN_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/**
 * Starts the child and writes the payload to its stdin. Returns undefined when nothing is sent, else
 * { handedOver }, a promise that resolves once stdin is written or has failed. It never rejects.
 */
function startNotifyChild(event, payload) {
  if (process.env.OMC_NOTIFY === "0") return undefined;
  if (offRecordMarkedSync(payload.sessionId)) return undefined;

  const notificationsModule = join(pluginRootDir(), "dist", "notifications", "index.js");
  if (!existsSync(notificationsModule)) return undefined;

  const childSource = `import(${JSON.stringify(pathToFileURL(notificationsModule).href)})\n` +
    `  .then(async ({ notify }) => {\n` +
    `    let raw = "";\n` +
    `    process.stdin.setEncoding("utf8");\n` +
    `    for await (const chunk of process.stdin) raw += chunk;\n` +
    `    await notify(${JSON.stringify(event)}, JSON.parse(raw));\n` +
    `  })\n` +
    `  .catch(() => {});`;

  try {
    const child = spawn(process.execPath, ["--input-type=module", "-e", childSource], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
      env: {
        ...process.env,
        OMC_HOOK_BACKGROUND_CHILD: "1",
      },
    });
    child.on("error", () => {});
    const handedOver = new Promise((resolveHandedOver) => {
      child.stdin.on("error", resolveHandedOver);
      child.stdin.end(JSON.stringify(payload), resolveHandedOver);
    });
    child.unref();
    return { handedOver };
  } catch {
    return undefined;
  }
}

/** Starts a notification child and returns true, or false when nothing was sent. Does not wait for the child. */
export function dispatchNotificationInBackground(event, payload) {
  return startNotifyChild(event, payload) !== undefined;
}

/**
 * Starts a notification child and resolves true once the payload is on its stdin, or after HAND_OVER_MS at the latest.
 * Resolves false when nothing was sent. The caller can exit right after: the child no longer holds the hook's output.
 */
export async function dispatchNotificationAndHandOver(event, payload) {
  const started = startNotifyChild(event, payload);
  if (!started) return false;
  let timer;
  const cap = new Promise((resolveCap) => {
    timer = setTimeout(resolveCap, HAND_OVER_MS);
  });
  await Promise.race([started.handedOver, cap]);
  clearTimeout(timer);
  return true;
}
