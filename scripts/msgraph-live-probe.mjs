#!/usr/bin/env node
/* global console, fetch, process, URLSearchParams */
// Owner probe for the msgraph channel source. It calls the real Microsoft Graph with the app registration in the
// environment, so run it only where that registration is in use:
//   MSGRAPH_TENANT_ID=... MSGRAPH_CLIENT_ID=... MSGRAPH_CLIENT_SECRET=... node scripts/msgraph-live-probe.mjs
// It gets an application token, lists the subscriptions of the app and prints their ids, resources and expiry times.
// It prints no token and no client secret. Nothing is created, changed or deleted.

const REQUIRED = ['MSGRAPH_TENANT_ID', 'MSGRAPH_CLIENT_ID', 'MSGRAPH_CLIENT_SECRET'];
const GRAPH = 'https://graph.microsoft.com/v1.0';

async function accessToken(env) {
  const response = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(env.MSGRAPH_TENANT_ID)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.MSGRAPH_CLIENT_ID,
      client_secret: env.MSGRAPH_CLIENT_SECRET,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }).toString(),
  });
  if (!response.ok) throw new Error(`token request failed: HTTP ${response.status}`);
  const reply = await response.json();
  return reply.access_token;
}

async function listSubscriptions(token) {
  const response = await fetch(`${GRAPH}/subscriptions`, { headers: { Authorization: `Bearer ${token}` } });
  if (!response.ok) throw new Error(`list subscriptions failed: HTTP ${response.status}`);
  const page = await response.json();
  return (page.value ?? []).map((item) => ({
    id: item.id,
    resource: item.resource,
    notificationUrl: item.notificationUrl,
    expirationDateTime: item.expirationDateTime,
  }));
}

async function main() {
  const missing = REQUIRED.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`not set: ${missing.join(', ')}`);
    process.exitCode = 2;
    return;
  }
  const token = await accessToken(process.env);
  const subscriptions = await listSubscriptions(token);
  console.log(JSON.stringify({ subscriptions }, null, 2));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
