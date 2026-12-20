#!/usr/bin/env node
'use strict';
// Kiro login by device code: Builder ID and IAM Identity Center (AWS SSO-OIDC), and Google or GitHub through Kiro's social
// auth service. The user confirms the code in a browser on any machine, so no local server is needed (works over SSH).
// The token file is written mode 0600 and no token is ever printed. A refresh that the service refuses for good
// (invalid_grant, expired_token, invalid_client, or HTTP 400/401 of the social service) raises KiroLoginError: the account
// must log in again with this command.
// Ported from oh-my-pi (MIT, packages/ai/LICENSE): packages/ai/src/registry/oauth/kiro.ts (device grant, social device flow,
// refresh). The OIDC calls send a minimal header set; the Kiro CLI identity is used on the runtime calls only.
//
//   provider-kiro-login.cjs --file <token file> [--start-url URL] [--region REGION]     Builder ID or Identity Center
//   provider-kiro-login.cjs --file <token file> --social google|github                  social sign-in
// Exit codes: 0 logged in, 1 failure, 2 bad arguments.

const { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { dirname } = require('node:path');

const SCOPES = ['codewhisperer:completions', 'codewhisperer:analysis', 'codewhisperer:conversations'];
const BUILDER_ID_START_URL = 'https://view.awsapps.com/start';
const BUILDER_ID_REGION = 'us-east-1';
const SOCIAL_AUTH_URL = 'https://prod.us-east-1.auth.desktop.kiro.dev';
const KIRO_CLI_SOCIAL_CLIENT_ID = 'Kiro-CLI';
const SOCIAL_HEADERS = Object.freeze({ 'content-type': 'application/json', 'user-agent': 'Kiro-CLI', accept: '*/*', 'accept-encoding': 'gzip' });
const DEFINITIVE = new Set(['invalid_grant', 'InvalidGrantException', 'expired_token', 'ExpiredTokenException', 'invalid_client']);
const DEFAULT_LIFETIME_MS = 3600000;
const SLOW_DOWN_STEP_MS = 5000;

// A login the service refuses for good, or a login that failed. `definitive` tells the caller the account must log in again.
class KiroLoginError extends Error {
  constructor(message, { definitive = false } = {}) {
    super(message);
    this.name = 'KiroLoginError';
    this.definitive = definitive;
  }
}

async function postJson(fetchFn, url, body, headers) {
  let response;
  try {
    response = await fetchFn(url, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (error) {
    throw new KiroLoginError(`cannot reach ${url}: ${error?.cause?.code ?? error?.name ?? 'error'}`);
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  return { ok: response.ok, status: response.status, data: data && typeof data === 'object' ? data : {} };
}

function tokensOf(data, fallback) {
  if (typeof data.accessToken !== 'string' || data.accessToken === '') throw new KiroLoginError('Kiro returned no access token');
  const refresh = typeof data.refreshToken === 'string' && data.refreshToken !== '' ? data.refreshToken : fallback.refreshToken;
  if (!refresh) throw new KiroLoginError('Kiro response missing refreshToken');
  const expires = typeof data.expiresIn === 'number' && data.expiresIn > 0 ? Date.now() + data.expiresIn * 1000 : Date.now() + DEFAULT_LIFETIME_MS;
  return { accessToken: data.accessToken, refreshToken: refresh, expiresAt: expires };
}

// Polls one device grant until it completes, the service refuses it, or its lifetime ends. Honors the interval and slow_down.
async function pollDevice(poll, { intervalMs, expiresInMs, sleep }) {
  let interval = intervalMs;
  const until = Date.now() + expiresInMs;
  for (;;) {
    if (Date.now() > until) throw new KiroLoginError('the device code expired; run provider-kiro-login again');
    await sleep(interval);
    const state = await poll();
    if (state.status === 'complete') return state.value;
    if (state.status === 'slow_down') interval += SLOW_DOWN_STEP_MS;
  }
}

// Builder ID or Identity Center: register a client, run the device grant, and return the credential.
async function loginIdentityCenter({ fetchFn = fetch, startUrl = BUILDER_ID_START_URL, region = BUILDER_ID_REGION, sleep, onCode }) {
  const oidc = `https://oidc.${region}.amazonaws.com`;
  const oidcHeaders = { 'content-type': 'application/json', 'user-agent': 'aws-sdk-rust/1.6.0 ua/2.1', accept: '*/*' };
  const client = await postJson(fetchFn, `${oidc}/client/register`, { clientName: 'Kiro CLI', clientType: 'public', scopes: SCOPES }, oidcHeaders);
  if (!client.ok || !client.data.clientId || !client.data.clientSecret) throw new KiroLoginError('Kiro client registration failed');
  const { clientId, clientSecret } = client.data;
  const device = await postJson(fetchFn, `${oidc}/device_authorization`, { clientId, clientSecret, startUrl }, oidcHeaders);
  if (!device.ok || !device.data.deviceCode) throw new KiroLoginError('Kiro device authorization failed');
  onCode({ userCode: device.data.userCode, url: device.data.verificationUriComplete });
  const tokens = await pollDevice(
    async () => {
      const grant = await postJson(fetchFn, `${oidc}/token`, { clientId, clientSecret, deviceCode: device.data.deviceCode, grantType: 'urn:ietf:params:oauth:grant-type:device_code' }, oidcHeaders);
      const error = grant.data.error;
      if (error === 'authorization_pending') return { status: 'pending' };
      if (error === 'slow_down') return { status: 'slow_down' };
      if (!grant.ok || error) throw new KiroLoginError(`Kiro device authorization rejected${error ? `: ${error}` : ''}`);
      return { status: 'complete', value: tokensOf(grant.data, {}) };
    },
    { intervalMs: Number(device.data.interval ?? 5) * 1000, expiresInMs: Number(device.data.expiresIn ?? 600) * 1000, sleep },
  );
  return { kind: startUrl === BUILDER_ID_START_URL ? 'builder-id' : 'identity-center', ...tokens, clientId, clientSecret, oidcRegion: region, startUrl };
}

// Google or GitHub through Kiro's social service: no client registration, the service issues the tokens.
async function loginSocial({ fetchFn = fetch, provider, sleep, onCode }) {
  const label = provider === 'github' ? 'GitHub' : 'Google';
  const loginProvider = provider === 'github' ? 'Github' : 'Google';
  const device = await postJson(fetchFn, `${SOCIAL_AUTH_URL}/oauth/device/authorization`, { clientId: KIRO_CLI_SOCIAL_CLIENT_ID, loginProvider }, SOCIAL_HEADERS);
  if (!device.ok || !device.data.deviceCode) throw new KiroLoginError('Kiro device authorization failed');
  onCode({ userCode: device.data.userCode, url: device.data.verificationUriComplete, label });
  const tokens = await pollDevice(
    async () => {
      const poll = await postJson(fetchFn, `${SOCIAL_AUTH_URL}/oauth/device/poll`, { deviceCode: device.data.deviceCode, clientId: KIRO_CLI_SOCIAL_CLIENT_ID }, SOCIAL_HEADERS);
      if (poll.data.status === 'authorization_pending') return { status: 'pending' };
      if (poll.data.status === 'slow_down') return { status: 'slow_down' };
      if (!poll.ok || !poll.data.accessToken) throw new KiroLoginError(`Kiro ${label} sign-in was not completed`);
      return { status: 'complete', value: tokensOf(poll.data, {}) };
    },
    { intervalMs: Number(device.data.intervalInMilliseconds ?? 5000), expiresInMs: Number(device.data.expiresInMilliseconds ?? 600000), sleep },
  );
  return { kind: 'social', provider, ...tokens };
}

// Writes the credential through a temporary file, mode 0600, and never prints it.
function saveCredential(file, credential) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(credential)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

function loadCredential(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

// Refreshes an Identity Center or Builder ID credential, or a social one. Definitive refusals raise KiroLoginError(definitive).
async function refreshCredential(file, { fetchFn = fetch } = {}) {
  const current = loadCredential(file);
  let response;
  if (current.kind === 'social') {
    response = await postJson(fetchFn, `${SOCIAL_AUTH_URL}/refreshToken`, { refreshToken: current.refreshToken }, SOCIAL_HEADERS);
    if (!response.ok) {
      throw new KiroLoginError(`Kiro login is no longer valid (HTTP ${response.status}): run provider-kiro-login again`, { definitive: response.status === 400 || response.status === 401 });
    }
  } else {
    const oidc = `https://oidc.${current.oidcRegion}.amazonaws.com`;
    response = await postJson(fetchFn, `${oidc}/token`, { grantType: 'refresh_token', refreshToken: current.refreshToken, clientId: current.clientId, clientSecret: current.clientSecret }, { 'content-type': 'application/json', accept: '*/*' });
    if (!response.ok || response.data.error) {
      const error = response.data.error ?? `HTTP ${response.status}`;
      throw new KiroLoginError(`Kiro login is no longer valid (${error}): run provider-kiro-login again`, { definitive: DEFINITIVE.has(error) || response.status === 400 || response.status === 401 });
    }
  }
  const next = { ...current, ...tokensOf(response.data, current) };
  saveCredential(file, next);
  return next;
}

function parseArgs(argv) {
  const args = { file: null, startUrl: BUILDER_ID_START_URL, region: BUILDER_ID_REGION, social: null };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--file' && value) args.file = value;
    else if (flag === '--start-url' && value) args.startUrl = value;
    else if (flag === '--region' && value) args.region = value;
    else if (flag === '--social' && (value === 'google' || value === 'github')) args.social = value;
    else throw new KiroLoginError('usage: provider-kiro-login.cjs --file FILE [--start-url URL] [--region REGION] | --file FILE --social google|github');
    i++;
  }
  if (!args.file) throw new KiroLoginError('provider-kiro-login needs --file FILE');
  return args;
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`provider-kiro-login: ${error.message}\n`);
    return 2;
  }
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const onCode = ({ userCode, url, label }) => {
    process.stderr.write(`Open ${url} and confirm the code ${userCode}${label ? ` with ${label}` : ''}.\n`);
  };
  try {
    const credential = args.social
      ? await loginSocial({ provider: args.social, sleep, onCode })
      : await loginIdentityCenter({ startUrl: args.startUrl, region: args.region, sleep, onCode });
    saveCredential(args.file, credential);
    process.stderr.write('provider-kiro-login: logged in\n');
    return 0;
  } catch (error) {
    process.stderr.write(`provider-kiro-login: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main, loginIdentityCenter, loginSocial, refreshCredential, saveCredential, loadCredential, KiroLoginError };
