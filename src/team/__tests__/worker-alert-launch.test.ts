import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { leadAlertSettings } from '../../../scripts/lib/worker-alert-env.cjs';
import {
  awaitWorkerLaunchAcknowledgement,
  buildWindowsSupervisorInvocation,
  buildWorkerLaunchBootstrapSpec,
  prepareWorkerLaunchAttempt,
  runWorkerLaunchBootstrap,
} from '../worker-launch-ack.js';

const PANEL_TOKEN = 'tok-panel';
const SETTINGS_TOKEN = 'tok-settings';
const LAUNCH_WAIT_TIMEOUT_MS = 15_000;

// Each test gives the launch a project directory, a separate HOME whose settings.json may hold a token, and a directory for the
// provider's report. The token must stay out of the project and the HOME state; the report sits outside both, as in the account tests.
let fixture = '';
let home = '';
let reportDir = '';

async function makeDir(prefix: string): Promise<string> {
  return realpathSync.native(await mkdtemp(join(tmpdir(), prefix)));
}

/** The lead's alert switches, as the lead writes them at start. */
function leadSwitch(): string {
  const lead = leadAlertSettings({ OMC_TELEGRAM: '1' });
  if (!lead) throw new Error('worker_alert_test_lead_missing');
  return lead;
}

beforeEach(async () => {
  fixture = await makeDir('worker-alert-launch-');
  home = await makeDir('worker-alert-launch-home-');
  reportDir = await makeDir('worker-alert-launch-report-');
  execFileSync('git', ['init', '-q'], { cwd: fixture });
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OMC_HOME', join(home, 'omc-home'));
  vi.stubEnv('OMC_STATE_DIR', join(home, 'state'));
  // Cleared so that a test sees only the token it sets; an empty value counts as absent everywhere a chat token is read.
  vi.stubEnv('OMC_TELEGRAM_BOT_TOKEN', '');
  vi.stubEnv('OMC_TELEGRAM_CHAT_ID', '');
  vi.stubEnv('OMC_TELEGRAM_NOTIFIER_BOT_TOKEN', '');
  vi.stubEnv('OMC_TELEGRAM_NOTIFIER_CHAT_ID', '');
  vi.stubEnv('OMC_TELEGRAM_NOTIFIER_UID', '');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(fixture, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
  await rm(reportDir, { recursive: true, force: true });
});

/** Installs a fake container runtime that runs the node program given after it, so a container launch needs no runtime on the host. */
function installFakeDocker(): string {
  const script = join(reportDir, 'docker');
  writeFileSync(script, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, 'utf8');
  chmodSync(script, 0o755);
  return script;
}

/** Every file under dir, read as text by the caller, so a test can search the launch state for a token. */
async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await filesUnder(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

/** Fails if any file under the project or the HOME holds the token, except the settings file that is the token's source. */
async function expectNoTokenInState(token: string, except: readonly string[] = []): Promise<void> {
  for (const dir of [fixture, home]) {
    for (const file of await filesUnder(dir)) {
      if (except.includes(file)) continue;
      expect(await readFile(file, 'utf8'), file).not.toContain(token);
    }
  }
}

interface ProviderReport {
  alert: string | null;
  argv: string[];
}

/**
 * Starts a launch whose provider writes the value of OMC_WORKER_ALERT_ENV and its argv to a report file, and waits for the launch
 * to be acknowledged. The launch itself finishes when the provider exits.
 */
async function startLaunch(providerEnv: Record<string, string>, binary = process.execPath) {
  const launchAttempt = await prepareWorkerLaunchAttempt({
    cwd: fixture,
    teamName: 'alert-team',
    workerName: 'worker-1',
    instanceId: randomUUID(),
    paneId: '%2',
    provider: 'codex',
    runtimeCliPath: '/runtime-cli.cjs',
  });
  const report = join(reportDir, 'provider.json');
  const providerScript = `require('node:fs').writeFileSync(${JSON.stringify(report)},JSON.stringify({alert:process.env.OMC_WORKER_ALERT_ENV??null,argv:process.argv}));setTimeout(()=>process.exit(0),2_000)`;
  const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, [binary, '-e', providerScript], fixture, {
    releaseAfterSpawn: true,
    providerEnv,
  });
  const bootstrap = runWorkerLaunchBootstrap(spec);
  await expect(awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: LAUNCH_WAIT_TIMEOUT_MS, pollIntervalMs: 5 }))
    .resolves.toEqual({ ok: true });
  return { spec, bootstrap, report };
}

async function readReport(report: string): Promise<ProviderReport> {
  return JSON.parse(await readFile(report, 'utf8')) as ProviderReport;
}

describe.runIf(process.platform !== 'win32')('worker launch with a chat alert (POSIX)', () => {
  it('gives a host worker the panel token in OMC_WORKER_ALERT_ENV, and keeps it out of the spec, the argv and the launch files', async () => {
    vi.stubEnv('OMC_TELEGRAM_BOT_TOKEN', PANEL_TOKEN);
    vi.stubEnv('OMC_TELEGRAM_CHAT_ID', 'chat-panel');
    const { spec, bootstrap, report } = await startLaunch({ OMC_WORKER_ALERT_LEAD: leadSwitch() });

    await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
    const seen = await readReport(report);
    expect(seen.alert).toContain(PANEL_TOKEN);
    expect(JSON.stringify(seen.argv)).not.toContain(PANEL_TOKEN);
    expect(JSON.stringify(spec.provider_env)).not.toContain(PANEL_TOKEN);
    expect(JSON.stringify(await bootstrap)).not.toContain(PANEL_TOKEN);
    await expectNoTokenInState(PANEL_TOKEN);
  });

  it('reads the chat token from the env block of settings.json in the HOME, and keeps it out of the launch state', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    const settings = join(home, '.claude', 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_TELEGRAM_BOT_TOKEN: SETTINGS_TOKEN, OMC_TELEGRAM_CHAT_ID: 'chat-settings' } }));
    const { spec, bootstrap, report } = await startLaunch({ OMC_WORKER_ALERT_LEAD: leadSwitch() });

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    expect((await readReport(report)).alert).toContain(SETTINGS_TOKEN);
    expect(JSON.stringify(spec.provider_env)).not.toContain(SETTINGS_TOKEN);
    expect(JSON.stringify(await bootstrap)).not.toContain(SETTINGS_TOKEN);
    await expectNoTokenInState(SETTINGS_TOKEN, [settings]);
  });

  it('gives no alert env to a launch whose lead has no alert switch, even with a panel token', async () => {
    vi.stubEnv('OMC_TELEGRAM_BOT_TOKEN', PANEL_TOKEN);
    vi.stubEnv('OMC_TELEGRAM_CHAT_ID', 'chat-panel');
    const { bootstrap, report } = await startLaunch({});

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    expect((await readReport(report)).alert).toBeNull();
    await expectNoTokenInState(PANEL_TOKEN);
  });

  it('gives no alert env to a container launch, even with a lead switch and a panel token', async () => {
    vi.stubEnv('OMC_TELEGRAM_BOT_TOKEN', PANEL_TOKEN);
    vi.stubEnv('OMC_TELEGRAM_CHAT_ID', 'chat-panel');
    const { spec, bootstrap, report } = await startLaunch({ OMC_WORKER_ALERT_LEAD: leadSwitch() }, installFakeDocker());

    await expect(bootstrap).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
    expect((await readReport(report)).alert).toBeNull();
    expect(JSON.stringify(spec.provider_env)).not.toContain(PANEL_TOKEN);
    await expectNoTokenInState(PANEL_TOKEN);
  });

  it('gives a recovery launch the alert env when its gate env names the lead switch, and keeps the token out of the spec', async () => {
    vi.stubEnv('OMC_TELEGRAM_BOT_TOKEN', PANEL_TOKEN);
    vi.stubEnv('OMC_TELEGRAM_CHAT_ID', 'chat-panel');
    const gate = { providerArgv: ['/usr/bin/codex'], env: { OMC_WORKER_ALERT_LEAD: leadSwitch() } };
    const { spec, bootstrap, report } = await startLaunch({ OMC_RECOVERY_GATE_SPEC: JSON.stringify(gate) });

    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    expect((await readReport(report)).alert).toContain(PANEL_TOKEN);
    expect(JSON.stringify(spec.provider_env)).not.toContain(PANEL_TOKEN);
    await expectNoTokenInState(PANEL_TOKEN);
  });
});

describe('Windows supervisor alert environment', () => {
  it('passes the alert env only in the supervisor payload; the digest and the canonical JSON do not depend on it', async () => {
    const launchAttempt = await prepareWorkerLaunchAttempt({
      cwd: fixture,
      teamName: 'alert-team',
      workerName: 'worker-1',
      instanceId: randomUUID(),
      paneId: '%2',
      provider: 'codex',
      runtimeCliPath: '/runtime-cli.cjs',
    });
    const spec = buildWorkerLaunchBootstrapSpec(launchAttempt, ['codex'], fixture, {
      platform: 'win32',
      providerEnv: { OMC_WORKER_ALERT_LEAD: leadSwitch() },
    });
    const invoke = (token: string) => buildWindowsSupervisorInvocation(spec, { SystemRoot: 'C:\\Windows' }, {
      OMC_WORKER_ALERT_ENV: JSON.stringify({ OMC_TELEGRAM_BOT_TOKEN: token }),
    });
    const payloadOf = (invocation: ReturnType<typeof invoke>) => {
      if (!invocation.stdinPayload) throw new Error('worker_alert_test_supervisor_payload_missing');
      return JSON.parse(invocation.stdinPayload) as {
        provider_env: Record<string, string>;
        canonical_json: string;
        authority_digest: string;
      };
    };
    const firstInvocation = invoke('tok-first');
    const secondInvocation = invoke('tok-second');
    const first = payloadOf(firstInvocation);
    const second = payloadOf(secondInvocation);

    expect(first.provider_env.OMC_WORKER_ALERT_ENV).toContain('tok-first');
    expect(second.provider_env.OMC_WORKER_ALERT_ENV).toContain('tok-second');
    expect(first.authority_digest).toBe(spec.authority_digest);
    expect(second.authority_digest).toBe(spec.authority_digest);
    expect(first.canonical_json).toBe(second.canonical_json);
    expect(first.canonical_json).not.toContain('tok-first');
    expect(JSON.stringify(spec.provider_env)).not.toContain('tok-first');
    expect(firstInvocation.command).not.toContain('tok-first');
    expect(firstInvocation.args.join(' ')).not.toContain('tok-first');
  });
});
