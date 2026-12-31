/**
 * Logic behind `omc a2a agents list|show|enable|disable` and `omc a2a discover`.
 * Every function returns an exit code and writes through the context, so the
 * CLI wiring in src/cli/commands/a2a.ts stays a thin layer.
 *
 * Discovery is a person's command: the URL comes from the command line, never
 * from a model's tool call.
 */

import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import { getGlobalOmcStatePath } from '../utils/paths.js';
import { fetchAgentCard } from './card.js';
import { channelFingerprint, ensureChannelKeys, knockUntilDecided, readChannel } from './channel.js';
import { KnockRefusedError, sendKnock, visibleControls } from './client.js';
import { guardEnabled } from './guard.js';
import { requireSecureEndpoint, runAuthorizationCodeFlow, writeStoredTokens } from './oauth.js';
import { rpcMethods } from './rpc.js';
import { verifyAgentCardSignature } from './signature.js';
import {
  findAgent,
  loadA2aRegistry,
  setAgentEnabled,
  userAgentsFile,
  type A2aAgentEntry,
} from './registry.js';
import {
  addPendingPeer,
  cardOf,
  createIdentity,
  decodeCard,
  encodeCard,
  readIdentity,
  readTrust,
  setPeerStatus,
  writeTrust,
  type PeerStatus,
} from './trust.js';

export interface A2aCommandContext {
  cwd: string;
  /** Directory holding the user file; defaults to the OMC config dir. */
  userConfigDir?: string;
  /** Directory holding identity.json and trust.json; defaults to the global OMC state dir's a2a folder. */
  stateDir?: string;
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
}

export const A2A_SWITCH_MESSAGE = 'omc a2a is off. Set OMC_A2A=1 to use it.';
export const A2A_PEERS_SWITCH_MESSAGE = 'omc a2a peers is off. Set OMC_A2A=1 and OMC_A2A_PEERS=1 to use it.';

const AGENT_NAME = /^[a-z0-9_-]+$/;
const DISCOVER_TIMEOUT_MS = 30_000;

export function a2aSwitchOn(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_A2A === '1';
}

export function a2aPeersSwitchOn(env: NodeJS.ProcessEnv): boolean {
  return a2aSwitchOn(env) && env.OMC_A2A_PEERS === '1';
}

function describeAuth(agent: A2aAgentEntry): string {
  const auth = agent.auth;
  if (!auth) return 'none';
  if (auth.type === 'apiKey') return `apiKey (header ${auth.name ?? 'X-API-Key'})`;
  if (auth.type === 'http') return `http (${auth.scheme})`;
  return auth.type;
}

function describeCard(agent: A2aAgentEntry): string {
  return agent.agentCardUrl ?? 'inline agent_card_json';
}

/** Reports the switch and the registry's diagnostics; returns the registry, or undefined when the switch is off. */
function registryOrRefuse(ctx: A2aCommandContext): ReturnType<typeof loadA2aRegistry> | undefined {
  if (!a2aSwitchOn(ctx.env)) {
    ctx.err(A2A_SWITCH_MESSAGE);
    return undefined;
  }
  const registry = loadA2aRegistry({ cwd: ctx.cwd, userConfigDir: ctx.userConfigDir });
  for (const diagnostic of registry.diagnostics) ctx.err(`warning: ${diagnostic}`);
  return registry;
}

export async function listAgents(ctx: A2aCommandContext): Promise<number> {
  const registry = registryOrRefuse(ctx);
  if (!registry) return 1;
  if (registry.agents.length === 0) ctx.out('no remote agents configured');
  for (const agent of registry.agents) {
    ctx.out(`${agent.name}\t${agent.source}\t${agent.enabled ? 'enabled' : 'disabled'}\t${describeCard(agent)}`);
  }
  return 0;
}

export async function showAgent(ctx: A2aCommandContext, name: string): Promise<number> {
  const registry = registryOrRefuse(ctx);
  if (!registry) return 1;
  const agent = findAgent(registry, name);
  if (!agent) {
    ctx.err(`no remote agent named "${name}"`);
    return 1;
  }
  // Auth shows its type only: the value may be a secret, or a command to run.
  ctx.out(`name: ${agent.name}`);
  ctx.out(`source: ${agent.source} (${agent.file})`);
  ctx.out(`state: ${agent.enabled ? 'enabled' : 'disabled'}`);
  ctx.out(`card: ${describeCard(agent)}`);
  ctx.out(`auth: ${describeAuth(agent)}`);
  ctx.out(`timeout: ${agent.timeoutSeconds}s`);
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The oauth2 authorizationCode flow of the card: the 0.3 `type: "oauth2"` scheme, or the 1.0 `oauth2SecurityScheme`
 * (ProtoJSON, so `scopes` is a map from scope name to description).
 */
function cardAuthorizationCodeFlow(card: unknown, name: string): Record<string, unknown> {
  const schemes = isRecord(card) && isRecord(card.securitySchemes) ? Object.values(card.securitySchemes) : [];
  for (const scheme of schemes) {
    if (!isRecord(scheme)) continue;
    const oauth = scheme.type === 'oauth2' ? scheme : scheme.oauth2SecurityScheme;
    if (!isRecord(oauth) || !isRecord(oauth.flows)) continue;
    const flow = oauth.flows.authorizationCode;
    if (isRecord(flow)) return flow;
  }
  throw new Error(`the agent card of "${name}" has no oauth2 authorizationCode flow; set authorization_url and token_url in the entry`);
}

/** One endpoint of the card's flow, for an entry that does not set it. */
function endpointFromFlow(flow: Record<string, unknown>, field: 'authorizationUrl' | 'tokenUrl', name: string): string {
  const value = flow[field];
  if (typeof value === 'string') return value;
  throw new Error(`the agent card of "${name}" has no ${field} in its oauth2 authorizationCode flow; set it in the entry`);
}

/** `omc a2a login <name>`: sign in through the browser and store the tokens. */
export async function loginAgent(ctx: A2aCommandContext, name: string): Promise<number> {
  const registry = registryOrRefuse(ctx);
  if (!registry) return 1;
  const agent = findAgent(registry, name);
  if (!agent) {
    ctx.err(`no remote agent named "${name}"`);
    return 1;
  }
  if (!agent.enabled) {
    ctx.err(`"${name}" is disabled; enable it before logging in`);
    return 1;
  }
  const auth = agent.auth;
  if (auth?.type !== 'oauth') {
    ctx.err(`"${name}" does not use oauth`);
    return 1;
  }
  try {
    // The card is read only for what the entry does not set. There is no token yet, so it is fetched without credentials.
    // When the entry sets both endpoints, the card only supplies the scopes: a card that cannot give them is a warning, and
    // the login goes on without scopes.
    const endpointsInEntry = Boolean(auth.authorization_url && auth.token_url);
    let flow: Record<string, unknown> = {};
    if (!endpointsInEntry || auth.scopes === undefined) {
      try {
        const card = await fetchAgentCard(agent, ctx.env, { withCredentials: false });
        // Endpoints from a card are trusted only when the card came over https or loopback.
        if (agent.agentCardUrl) requireSecureEndpoint(agent.agentCardUrl);
        flow = cardAuthorizationCodeFlow(card, name);
      } catch (error) {
        if (!endpointsInEntry) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        ctx.err(`warning: could not read scopes from the agent card of "${name}" (${reason}); logging in without scopes`);
      }
    }
    const tokens = await runAuthorizationCodeFlow({
      name,
      auth,
      source: agent.source,
      authorizationUrl: auth.authorization_url ?? endpointFromFlow(flow, 'authorizationUrl', name),
      tokenUrl: auth.token_url ?? endpointFromFlow(flow, 'tokenUrl', name),
      scopes: auth.scopes ?? Object.keys(isRecord(flow.scopes) ? flow.scopes : {}),
      agentCardUrl: agent.agentCardUrl,
      env: ctx.env,
      onAuthorizationUrl: (url) => ctx.out(`Open this address to sign in if no browser opens: ${url}`),
    });
    writeStoredTokens(name, tokens);
  } catch (error) {
    ctx.err(`login failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  ctx.out(`logged in to ${name}`);
  return 0;
}

export async function setAgentEnabledByName(ctx: A2aCommandContext, name: string, enabled: boolean): Promise<number> {
  const registry = registryOrRefuse(ctx);
  if (!registry) return 1;
  const result = setAgentEnabled(registry, name, enabled);
  if (!result.ok) {
    ctx.err(result.reason);
    return 1;
  }
  ctx.out(`${name} ${enabled ? 'enabled' : 'disabled'} in ${result.file}`);
  return 0;
}

/** Read the user file for an add: a missing file is an empty list; an unreadable one is an error, never overwritten. */
function readUserEntries(file: string): unknown[] {
  if (!existsSync(file)) return [];
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error(`${file} must be a JSON array`);
  return parsed;
}

export async function discoverAgent(ctx: A2aCommandContext, url: string, addName: string | undefined): Promise<number> {
  if (!a2aSwitchOn(ctx.env)) {
    ctx.err(A2A_SWITCH_MESSAGE);
    return 1;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    ctx.err(`not a URL: ${url}`);
    return 1;
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    ctx.err('the agent card URL must be http or https');
    return 1;
  }
  if (addName !== undefined && !AGENT_NAME.test(addName)) {
    ctx.err(`name "${addName}" must match [a-z0-9_-]+`);
    return 1;
  }

  let card: Record<string, unknown>;
  let methods: ReturnType<typeof rpcMethods>;
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(DISCOVER_TIMEOUT_MS) });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      ctx.err(`agent card at ${url} redirected (HTTP ${response.status}); redirects are not followed, pass the final address`);
      return 1;
    }
    if (!response.ok) {
      ctx.err(`agent card at ${url} returned HTTP ${response.status}`);
      return 1;
    }
    const body: unknown = await response.json();
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      ctx.err('agent card is not a JSON object');
      return 1;
    }
    card = body as Record<string, unknown>;
    verifyAgentCardSignature(card, ctx.env);
    methods = rpcMethods(card);
  } catch (error) {
    ctx.err(`discover failed: ${visibleControls(error instanceof Error ? error.message : String(error), { singleLine: true })}`);
    return 1;
  }

  ctx.out(`card name: ${visibleControls(JSON.stringify(card.name ?? null), { singleLine: true })}`);
  ctx.out(`protocolVersion: ${visibleControls(JSON.stringify(card.protocolVersion ?? null), { singleLine: true })}`);
  ctx.out(`methods: ${methods.send}, ${methods.get}, ${methods.cancel}`);

  if (addName === undefined) return 0;

  const registry = loadA2aRegistry({ cwd: ctx.cwd, userConfigDir: ctx.userConfigDir });
  const file = userAgentsFile(ctx.userConfigDir);
  let entries: unknown[];
  try {
    entries = readUserEntries(file);
  } catch (error) {
    ctx.err(`cannot add to ${file}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  // A name in the raw file counts even when the loader rejected that entry: a second copy would make the name ambiguous.
  if (findAgent(registry, addName) || entries.some((entry) => isRecord(entry) && entry.name === addName)) {
    ctx.err(`an agent named "${addName}" already exists; choose another name or edit its entry`);
    return 1;
  }
  entries.push({ name: addName, agent_card_url: url });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  ctx.out(`added ${addName} to ${file}`);
  return 0;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reports the peers switch; returns the state dir, or undefined when the switch is off. */
function peersStateDirOrRefuse(ctx: A2aCommandContext): string | undefined {
  if (!a2aPeersSwitchOn(ctx.env)) {
    ctx.err(A2A_PEERS_SWITCH_MESSAGE);
    return undefined;
  }
  return ctx.stateDir ?? getGlobalOmcStatePath('a2a');
}

/** Prints this instance's card. The identity is created on first use; its name and address are fixed after that. */
export async function identityCommand(
  ctx: A2aCommandContext,
  options: { name?: string; address?: string },
): Promise<number> {
  const stateDir = peersStateDirOrRefuse(ctx);
  if (!stateDir) return 1;
  try {
    const existing = readIdentity(stateDir);
    if (existing && (options.name !== undefined || options.address !== undefined)) {
      ctx.err('the identity already exists; its name and address are fixed after the first run');
      return 1;
    }
    const identity = existing ?? createIdentity(stateDir, { name: options.name, address: options.address });
    const channelKey = guardEnabled(ctx.env) ? ensureChannelKeys(stateDir).publicKey : undefined;
    ctx.out(encodeCard(cardOf(identity, channelKey)));
    return 0;
  } catch (error) {
    ctx.err(`identity failed: ${messageOf(error)}`);
    return 1;
  }
}

/** Adds a peer from its card. The peer stays pending until `peers accept`. */
export async function addPeerCommand(ctx: A2aCommandContext, cardText: string): Promise<number> {
  const stateDir = peersStateDirOrRefuse(ctx);
  if (!stateDir) return 1;
  try {
    const identity = readIdentity(stateDir);
    if (!identity) {
      ctx.err('no identity in this state dir; run omc a2a id first');
      return 1;
    }
    const card = decodeCard(cardText);
    writeTrust(stateDir, addPendingPeer(readTrust(stateDir), card, identity));
    ctx.out(`added ${card.name} as pending`);
    return 0;
  } catch (error) {
    ctx.err(`peers add failed: ${messageOf(error)}`);
    return 1;
  }
}

/** Sets a peer to accepted or revoked. */
export async function setPeerStatusCommand(ctx: A2aCommandContext, name: string, status: PeerStatus): Promise<number> {
  const stateDir = peersStateDirOrRefuse(ctx);
  if (!stateDir) return 1;
  try {
    writeTrust(stateDir, setPeerStatus(readTrust(stateDir), name, status));
    ctx.out(`${name} ${status}`);
    // Accepting a peer prints the fingerprint of both instances' keys: the two sides compare it outside the channel.
    const identity = readIdentity(stateDir);
    const own = readChannel(stateDir);
    const peer = readTrust(stateDir).peers.find((entry) => entry.name === name);
    if (status === 'accepted' && identity && own && peer?.channelKey) {
      const fingerprint = channelFingerprint(
        { publicKey: identity.publicKey, channelKey: own.publicKey },
        { publicKey: peer.publicKey, channelKey: peer.channelKey },
      );
      ctx.out(`fingerprint ${fingerprint}`);
    }
    return 0;
  } catch (error) {
    ctx.err(`peers failed: ${messageOf(error)}`);
    return 1;
  }
}

/**
 * Knocks at the address of another instance until its owner accepts or revokes this one. Each answer is printed: the first knock
 * goes now, and the next one every 30 seconds while the answer is pending. Exits 0 when accepted; 1 when revoked, when the peer
 * refuses the knock (the reason is printed), or when no decision comes within 30 minutes.
 */
export async function knockCommand(ctx: A2aCommandContext, address: string): Promise<number> {
  const stateDir = peersStateDirOrRefuse(ctx);
  if (!stateDir) return 1;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(address);
  } catch {
    ctx.err(`not a URL: ${address}`);
    return 1;
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    ctx.err('the address must be http or https');
    return 1;
  }
  if (!readIdentity(stateDir)) {
    ctx.err('no identity in this state dir; run omc a2a id first');
    return 1;
  }
  const answer: { status?: string } = {};
  let outcome: 'decided' | 'timeout';
  try {
    outcome = await knockUntilDecided({
      send: async () => {
        try {
          answer.status = await sendKnock({ stateDir, address, env: ctx.env });
        } catch (error) {
          if (error instanceof KnockRefusedError) throw error;
          ctx.err(`knock failed, trying again: ${visibleControls(messageOf(error), { singleLine: true })}`);
          return;
        }
        ctx.out(`${address} answered ${visibleControls(answer.status ?? '', { singleLine: true })}`);
      },
      isDecided: () => answer.status === 'accepted' || answer.status === 'revoked',
    });
  } catch (error) {
    ctx.err(`knock refused: ${visibleControls(messageOf(error), { singleLine: true })}`);
    return 1;
  }
  if (outcome === 'timeout') {
    ctx.err('no decision on this knock within 30 minutes');
    return 1;
  }
  return answer.status === 'accepted' ? 0 : 1;
}

/** Lists peers as name, status and address. */
export async function listPeersCommand(ctx: A2aCommandContext): Promise<number> {
  const stateDir = peersStateDirOrRefuse(ctx);
  if (!stateDir) return 1;
  try {
    const { peers } = readTrust(stateDir);
    if (peers.length === 0) ctx.out('no peers');
    for (const peer of peers) {
      ctx.out(`${peer.name}\t${peer.status}\t${visibleControls(peer.address ?? '-', { singleLine: true })}`);
    }
    return 0;
  } catch (error) {
    ctx.err(`peers failed: ${messageOf(error)}`);
    return 1;
  }
}
