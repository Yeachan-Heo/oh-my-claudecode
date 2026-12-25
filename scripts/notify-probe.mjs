/* global process, console, fetch, AbortSignal, URLSearchParams */
/*
 * Owner probe for the outside-service channels. Checks the credentials against the live services and sends nothing.
 * Run by hand with the same OMC_* variables the channel uses:
 *   node scripts/notify-probe.mjs whatsapp-cloud   needs OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID, OMC_WHATSAPP_CLOUD_ACCESS_TOKEN
 *   node scripts/notify-probe.mjs teams            needs OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD, OMC_TEAMS_TENANT_ID
 * Prints statuses and public fields only; no credential is printed. A credential that is empty or has a space or a line
 * break inside is refused before any request. A request that fails prints the error name only, since the message can
 * echo the credential. Exit 0 when the check passes, 1 when it fails, 2 when a variable is missing or invalid.
 */

const TIMEOUT_MS = 10_000;

/** The value trimmed, or null when it is empty or holds a space or a line break inside (a value pasted wrongly). */
function credential(value) {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "" || /\s/.test(trimmed)) return null;
  return trimmed;
}

/** Runs one request. A failure prints the error name only, never the message. Returns null when the request failed. */
async function request(label, url, init) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    console.log(`${label}: request failed: ${error?.name ?? "error"}`);
    return null;
  }
}

async function whatsappCloud(env) {
  const phoneId = credential(env.OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID);
  const token = credential(env.OMC_WHATSAPP_CLOUD_ACCESS_TOKEN);
  if (phoneId === null || token === null) {
    console.error(
      "set OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID and OMC_WHATSAPP_CLOUD_ACCESS_TOKEN; each must be non-empty with no space or line break inside",
    );
    return 2;
  }
  const version = env.OMC_WHATSAPP_CLOUD_API_VERSION?.trim() || "v20.0";
  const response = await request("whatsapp-cloud", `https://graph.facebook.com/${version}/${phoneId}?fields=display_phone_number,verified_name`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (response === null) return 1;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.log(`whatsapp-cloud: HTTP ${response.status} ${body.error?.message ?? ""}`.trimEnd());
    return 1;
  }
  console.log(`whatsapp-cloud: ok, number ${body.display_phone_number ?? "?"}, name ${body.verified_name ?? "?"}`);
  return 0;
}

async function teams(env) {
  const appId = env.OMC_TEAMS_APP_ID?.trim();
  const appPassword = credential(env.OMC_TEAMS_APP_PASSWORD);
  const tenantId = env.OMC_TEAMS_TENANT_ID?.trim();
  if (!appId || !tenantId || appPassword === null) {
    console.error(
      "set OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD and OMC_TEAMS_TENANT_ID; the password must be non-empty with no space or line break inside",
    );
    return 2;
  }
  const response = await request("teams", `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: appId,
      client_secret: appPassword,
      scope: "https://api.botframework.com/.default",
    }).toString(),
  });
  if (response === null) return 1;
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.access_token !== "string") {
    console.log(`teams: HTTP ${response.status} ${body.error ?? ""}`.trimEnd());
    return 1;
  }
  console.log(`teams: ok, token issued for ${tenantId}, expires in ${body.expires_in ?? "?"} s`);
  return 0;
}

const target = process.argv[2];
const runners = new Map([
  ["whatsapp-cloud", whatsappCloud],
  ["teams", teams],
]);
const run = runners.get(target);
if (run === undefined) {
  console.error("usage: node scripts/notify-probe.mjs whatsapp-cloud|teams");
  process.exitCode = 2;
} else {
  process.exitCode = await run(process.env);
}
