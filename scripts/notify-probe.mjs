/* global process, console, fetch, AbortSignal, URLSearchParams */
/*
 * Owner probe for the outside-service channels. Checks the credentials against the live services and sends nothing.
 * Run by hand with the same OMC_* variables the channel uses:
 *   node scripts/notify-probe.mjs whatsapp-cloud   needs OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID, OMC_WHATSAPP_CLOUD_ACCESS_TOKEN
 *   node scripts/notify-probe.mjs teams            needs OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD, OMC_TEAMS_TENANT_ID
 * Prints statuses and public fields only; the token is never printed. Exit 0 when the check passes, 1 when it fails,
 * 2 when a variable is missing.
 */

const TIMEOUT_MS = 10_000;

async function whatsappCloud(env) {
  const phoneId = env.OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID?.trim();
  const token = env.OMC_WHATSAPP_CLOUD_ACCESS_TOKEN?.trim();
  if (!phoneId || !token) {
    console.error("set OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID and OMC_WHATSAPP_CLOUD_ACCESS_TOKEN");
    return 2;
  }
  const version = env.OMC_WHATSAPP_CLOUD_API_VERSION?.trim() || "v20.0";
  const response = await fetch(`https://graph.facebook.com/${version}/${phoneId}?fields=display_phone_number,verified_name`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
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
  const appPassword = env.OMC_TEAMS_APP_PASSWORD?.trim();
  const tenantId = env.OMC_TEAMS_TENANT_ID?.trim();
  if (!appId || !appPassword || !tenantId) {
    console.error("set OMC_TEAMS_APP_ID, OMC_TEAMS_APP_PASSWORD and OMC_TEAMS_TENANT_ID");
    return 2;
  }
  const response = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: appId,
      client_secret: appPassword,
      scope: "https://api.botframework.com/.default",
    }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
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
