/**
 * Group "Models and providers": the model advisor, the Jev judgment points, provider accounts and proxy, external models and
 * per-agent models.
 */

import type { Effect, FeatureEntry, GroupFile, SettingEntry, Switch, WhenUnset } from '../types.js';

const OFF: WhenUnset = { state: 'off' };

/** The Jev switches that also accept the word true, next to 1 (their reader lists ['1', 'true']). */
const TRUE_ALSO = new Set<string>([
  'OMC_JEV_APPLIED_LOG',
  'OMC_JEV_GUARD',
  'OMC_JEV_LEARNER_HINT',
  'OMC_JEV_LOG_CONTEXT',
  'OMC_JEV_LOOP_RELEASE_ONLY',
  'OMC_JEV_MAX_EFFORT_ALWAYS',
  'OMC_JEV_MODEL_ROUTING_ALL_AGENTS',
  'OMC_JEV_MODEL_ROUTING_CONTEXT',
  'OMC_JEV_MODEL_ROUTING_DATA_NOTE',
  'OMC_JEV_MODEL_ROUTING_FABLE',
  'OMC_JEV_MODEL_ROUTING_HINTS',
  'OMC_JEV_MODEL_ROUTING_MARKER',
  'OMC_JEV_MODEL_ROUTING_NAMED_MODELS',
  'OMC_JEV_ROW_TELEMETRY',
  'OMC_JEV_SIMPLIFIER_APPLY',
  'OMC_JEV_STATE_OMIT_IDS',
]);

/** A switch that is on with "1" and off with "0". It also takes "true" when the variable is in TRUE_ALSO. */
const flag = (env: string): Switch => ({ kind: 'env', env, on: '1', off: '0', ...(TRUE_ALSO.has(env) ? { onAlso: ['true'] } : {}) });

/** An option of a feature that is switched with "1" and has no effect of its own unless its effects say so. */
const opt = (name: string, feature: string, title: string, summary: string, effects: Effect[] = [], whenUnset: WhenUnset = OFF): SettingEntry => ({
  kind: 'option',
  name,
  feature,
  title,
  summary,
  switch: flag(name),
  whenUnset,
  effects,
});

/** A value the user types. Its name and feature are all the panel needs. */
const val = (name: string, feature: string): SettingEntry => ({ kind: 'value', name, feature });

const sends = (when: 'on' | 'off', text: string, mode?: string): Effect => ({ kind: 'sends-data', when, text, ...(mode ? { mode } : {}) });
const writes = (when: 'on' | 'off', text: string): Effect => ({ kind: 'writes-files', when, text });
const costs = (when: 'on' | 'off', text: string, mode?: string): Effect => ({ kind: 'costs-money', when, text, ...(mode ? { mode } : {}) });
const blocks = (when: 'on' | 'off', text: string, mode?: string): Effect => ({ kind: 'blocks', when, text, ...(mode ? { mode } : {}) });
const removes = (when: 'on' | 'off', text: string): Effect => ({ kind: 'removes-protection', when, text });
const runs = (when: 'on' | 'off', text: string): Effect => ({ kind: 'runs-program', when, text });
const less = (when: 'on' | 'off', text: string, mode?: string): Effect => ({ kind: 'less-context', when, text, ...(mode ? { mode } : {}) });

const JEV_FEATURE = 'jev';

const features: FeatureEntry[] = [
  {
    id: 'advisor',
    group: 'models',
    title: 'Review by a second Claude',
    summary: 'About every 20 minutes, a second, paid Claude reads the new messages and warns of mistakes. Plugin only.',
    switch: flag('OMC_ADVISOR'),
    whenUnset: OFF,
    effects: [
      costs('on', 'Each advisor review is a paid model call; there is no session spending limit unless OMC_ADVISOR_SESSION_MAX_USD is set.'),
      sends('on', 'The new part of the session, with recognized secrets masked, goes to a Claude model. The reviewer can also open files of your project, and those are not masked.'),
      runs('on', 'Each review runs as a detached claude process that outlives the hook.'),
      writes('on', 'Review notes and counters are kept in the advisor folder of the OMC state directory.'),
      blocks('on', 'A blocker found by the advisor holds one Stop of the session.'),
    ],
    surface: 'both',
    needs: [{ kind: 'program', anyOf: ['claude'] }],
    docs: 'docs/REFERENCE.md#environment-variables',
  },
  {
    id: 'copilot-cli',
    group: 'models',
    title: 'Ask GitHub Copilot',
    summary: 'Send a question to GitHub Copilot with omc ask copilot. Each one uses a premium request of your plan.',
    switch: flag('OMC_COPILOT_CLI'),
    whenUnset: OFF,
    effects: [
      sends('on', 'Questions and file contents sent with omc ask go to GitHub Copilot.'),
      costs('on', 'Each prompt counts as one Copilot premium request on the account.'),
    ],
    surface: 'cli',
    needs: [
      { kind: 'program', anyOf: ['copilot'] },
      { kind: 'command', run: 'copilot login' },
    ],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'copilot-gateway',
    group: 'models',
    title: 'GitHub Copilot models for workers',
    summary: 'Run provider workers on the models of your GitHub Copilot subscription.',
    switch: flag('OMC_COPILOT_GATEWAY'),
    whenUnset: OFF,
    effects: [
      runs('on', 'The gateway runs as a detached process on 127.0.0.1 and serves the provider proxy.'),
      sends('on', 'Each provider turn is sent to GitHub Copilot through the Copilot SDK.'),
      costs('on', 'Each answered request is one premium request on the GitHub account.'),
      writes('on', 'Login asks first before it keeps the GitHub sign-in in a file under the gateway copilot-sdk folder; without a terminal it needs --allow-plaintext.'),
    ],
    surface: 'session',
    needs: [
      { kind: 'program', anyOf: ['python3', 'python'], minVersion: '3.11' },
      { kind: 'command', run: 'python3 -m pip install microsoft-copilot-sdk==2.0.6' },
      { kind: 'command', run: 'node scripts/provider/provider-copilot.mjs login' },
      { kind: 'command', run: 'node scripts/provider/provider-copilot.mjs start' },
      { kind: 'feature', anyOf: ['provider-workers'] },
    ],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'codex-discovery',
    group: 'models',
    title: 'Check the Codex model name',
    summary: 'When you run an OMC check, compare your Codex model with the list from the Codex program.',
    switch: flag('OMC_CODEX_DISCOVERY'),
    whenUnset: OFF,
    effects: [runs('on', 'Provider checks and omc config --validate start codex app-server, read its model list and stop it. With OMC_TEAM_PREFLIGHT=1, omc team does the same for its Codex workers and reads the usage limits.')],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['codex'] }],
    docs: 'docs/REFERENCE.md#environment-variables',
  },
  {
    id: 'kiro',
    group: 'models',
    title: 'Kiro models in provider profiles',
    summary: 'Let provider sessions and workers use Kiro models. Your conversation then goes to Kiro.',
    switch: flag('OMC_KIRO'),
    whenUnset: OFF,
    effects: [
      sends('on', 'Requests to Kiro models, with the conversation and code, carry the Kiro CLI identity.'),
      sends('on', 'Your account key is sent to Kiro when you check the account status, to read the credits, and when you list the Kiro models.'),
    ],
    surface: 'session',
    needs: [{ kind: 'feature', anyOf: ['provider-workers'] }],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'model-overlay',
    group: 'models',
    title: 'Extra rules for Claude (deprecated)',
    summary: 'Give Claude and its agents extra working rules at the start. Plugin only. The next major version drops it.',
    switch: flag('OMC_MODEL_OVERLAY'),
    whenUnset: OFF,
    effects: [less('on', 'A model-specific block of up to 1000 characters is added to the session start context and to the start context of subagents, so Claude reads text that is not there otherwise.')],
    surface: 'session',
    needs: [],
    docs: 'docs/MIGRATION.md',
  },
  {
    id: 'infer',
    group: 'models',
    title: 'Single AI calls from the terminal',
    summary: 'Add omc infer: ask a model or make images, speech, video or music with one command. Calls can cost money.',
    switch: flag('OMC_INFER'),
    whenUnset: OFF,
    effects: [
      costs('on', 'Model, image, speech, embedding, video and music calls are billed by the provider that answers them.'),
      sends('on', 'The prompt and any input files go to the provider CLI or service you choose.'),
      writes('on', 'Speech, images and finished video or music files are saved to disk, under .omc or the path you give.'),
      runs('on', 'Provider CLIs run as child processes, and video or music jobs run in a detached worker.'),
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['claude', 'codex', 'gemini'] }],
    docs: 'docs/REFERENCE.md#omc-infer',
  },
  {
    id: 'interop-tools-enabled',
    group: 'models',
    title: 'OMX tools for Agent SDK programs',
    summary: 'Give programs built on the Agent SDK tools to work with OMX. Not used by the plugin.',
    switch: flag('OMC_INTEROP_TOOLS_ENABLED'),
    whenUnset: OFF,
    effects: [writes('on', 'Tasks and messages sent through the bridge are saved as shared files in the interop folder.')],
    surface: 'cli',
    needs: [],
    docs: 'docs/TOOLS.md#disabling-tool-groups',
  },
  {
    id: 'interop-direct',
    group: 'models',
    title: 'Direct messages to OMX workers',
    summary: 'Let Agent SDK programs write into the mailboxes of an OMX team. Not used by the plugin.',
    switch: {
      kind: 'manual',
      howTo:
        'Set OMX_OMC_INTEROP_ENABLED=1, OMX_OMC_INTEROP_MODE=active and OMC_INTEROP_TOOLS_ENABLED=1 in the shell before starting.',
    },
    whenUnset: OFF,
    effects: [writes('on', 'In active mode the SDK interop tool writes messages straight into OMX team mailboxes.')],
    surface: 'cli',
    needs: [{ kind: 'feature', anyOf: ['interop-tools-enabled'] }],
    docs: 'docs/FEATURES.md',
  },
  {
    id: JEV_FEATURE,
    group: 'models',
    title: 'Judgments from the Jev service',
    summary: 'Sends parts of your session to Jev, an outside service, for a second judgment on a few decisions.',
    switch: {
      kind: 'manual',
      env: 'OMC_JEV',
      off: 'off',
      howTo:
        'Set OMC_JEV to a judgment point, such as model-routing, or to all, in your shell, and set TYPESAFE_API_KEY (not needed for a loopback endpoint).',
    },
    whenUnset: {
      state: 'depends',
      note: 'Off unless OMC_JEV names a point. Also on in shadow when OMC_JEV_PROFILE names a profile and TYPESAFE_API_KEY or a loopback endpoint is set.',
    },
    effects: [
      sends('on', 'The masked state of each chosen judgment point is sent to the Jev API, cut to an excerpt length.'),
      writes('on', 'Each judgment, with its masked state, is written to shadow.jsonl in the Jev log directory.'),
      removes('on', 'In active mode a Jev answer that says the task is complete can release the Stop of a Ralph or autopilot loop.'),
    ],
    surface: 'session',
    needs: [{ kind: 'env', anyOf: ['TYPESAFE_API_KEY'] }],
    docs: 'docs/JEV.md',
  },
  {
    id: 'jev-onnx',
    group: 'models',
    title: 'Answer Jev questions on this computer',
    summary: 'Runs a small server here that answers Jev\'s questions with a downloaded model.',
    switch: flag('OMC_JEV_ONNX'),
    whenUnset: OFF,
    effects: [runs('on', 'omc jev-onnx serve listens on a loopback address and keeps the ONNX models loaded until it is stopped.')],
    surface: 'cli',
    needs: [
      { kind: 'command', run: 'omc jev-onnx install-runtime' },
      { kind: 'command', run: 'omc jev-onnx download <model>' },
      // scripts/jev-resolve.mjs reads either in the session (pre-tool-enforcer.mjs imports it); the profile names the address instead.
      { kind: 'env', anyOf: ['OMC_JEV_ENDPOINT', 'OMC_JEV_ENDPOINT_PROFILE'], readBy: 'session' },
    ],
    docs: 'docs/JEV.md',
  },
  {
    id: 'provider-agent-roles',
    group: 'models',
    title: 'Separate accounts for helper agents',
    summary: 'Send requests of chosen helper agents, for example executor, to an account kept for them.',
    switch: {
      kind: 'manual',
      howTo:
        'Set accountPool.enabled to true and give an account a roles list in the provider profile; the launcher then sets OMC_PROVIDER_AGENT_ROLES itself.',
    },
    whenUnset: OFF,
    effects: [writes('on', 'Writes the role of each subagent into the account state directory.')],
    surface: 'session',
    // scripts/provider/lib/settings.cjs: roles are written only while accountPool.enabled is true.
    needs: [
      // provider-accounts-launch.cjs, which starts an account-pool session, records no roles.
      { kind: 'command', run: 'OMC_PROVIDER_PROFILE=<profile> node <plugin dir>/scripts/provider/provider-launch.cjs --settings <settings.json>' },
      { kind: 'feature', anyOf: ['provider-proxy'] },
    ],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'provider-outage-fallback',
    group: 'models',
    title: 'Second provider when the first fails',
    summary: 'Send requests to another provider profile when all accounts are used up or the provider is down.',
    switch: {
      kind: 'manual',
      howTo:
        'Set accountPool.enabled and accountPool.fallbackProfile (the name of another defined profile, which also needs accountPool.enabled true) in the provider profile. An exhausted account pool then goes to the fallback profile. For a provider outage also set accountPool.fallbackOnOutage to true; that path takes only POST /v1/messages requests of the main account pool. Without accountPool.enabled no fallback runs.',
    },
    whenUnset: OFF,
    effects: [
      sends(
        'on',
        'Requests of an outage go to the fallback profile provider, with the model of the same tier; a request with thinking blocks stays on the main provider.',
      ),
      costs('on', "The fallback profile's provider bills the requests it takes."),
    ],
    surface: 'session',
    // scripts/provider/lib/profile.cjs: the fallback profile is checked only while accountPool.enabled is true.
    needs: [
      {
        kind: 'any',
        of: [
          { kind: 'feature', anyOf: ['account-pool'] },
          { kind: 'command', run: 'OMC_PROVIDER_PROFILE=<profile> node <plugin dir>/scripts/provider/provider-accounts-launch.cjs' },
          // This launcher does not start the proxy, and without the proxy no fallback runs.
          {
            kind: 'command',
            run: 'node <plugin dir>/scripts/provider/provider-proxy.mjs start --profile <profile> && OMC_PROVIDER_PROFILE=<profile> node <plugin dir>/scripts/provider/provider-launch.cjs --settings <settings.json>',
          },
        ],
      },
    ],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'provider-import',
    group: 'models',
    title: 'Add a provider from a link or file',
    summary: 'Turn on the command that writes a provider profile from a link or a JSON file.',
    switch: flag('OMC_PROVIDER_IMPORT'),
    whenUnset: OFF,
    effects: [writes('on', 'The import writes the new provider profile into the provider settings.')],
    surface: 'session',
    needs: [],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'provider-model-catalog',
    group: 'models',
    title: 'Size limits of provider models',
    summary: 'Look up how much text a provider\'s models can hold, so long sessions are shortened in time.',
    switch: flag('OMC_PROVIDER_MODEL_CATALOG'),
    whenUnset: OFF,
    effects: [less('on', 'A session compacts at the smallest context window of its models, which can be below the profile default.')],
    surface: 'both',
    // scripts/provider/provider-launch.cjs starts the catalog refresh of each provider-launch session.
    needs: [{ kind: 'feature', anyOf: ['provider-workers'] }],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'provider-translated-main',
    group: 'models',
    title: 'Main session on translated models',
    summary: 'Let your own session, not only workers, use a model that does not speak the Anthropic format.',
    switch: flag('OMC_PROVIDER_TRANSLATED_MAIN'),
    whenUnset: OFF,
    effects: [removes('on', 'The main session may run a model with a wire format other than Anthropic, which the launcher refuses by default.')],
    surface: 'session',
    // scripts/provider/provider-launch.cjs: a translated model starts only through the proxy, in a provider-launch session.
    needs: [{ kind: 'feature', anyOf: ['provider-workers'] }, { kind: 'feature', anyOf: ['provider-proxy'] }],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'provider-advisor-input',
    group: 'models',
    title: 'Show code to the workers\' advisor',
    summary: 'When a provider worker asks Claude for advice, also send its changes and the files it names.',
    switch: flag('OMC_PROVIDER_ADVISOR_INPUT'),
    whenUnset: OFF,
    effects: [
      sends('on', 'Named files, the task diff and untracked files are sent to the advisor model, within the size caps.'),
      less('on', 'The advisor reads files and the diff only up to the size caps; the rest is left out of its answer.'),
    ],
    surface: 'session',
    // scripts/provider/provider-advisor.cjs reads the task state of the provider team.
    needs: [{ kind: 'feature', anyOf: ['provider-workers'] }],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'provider-rescue',
    group: 'models',
    title: 'Advice for workers that are stuck',
    summary: 'Make a provider worker ask Claude for advice when the same check keeps failing.',
    switch: {
      kind: 'env',
      env: 'OMC_PROVIDER_RESCUE',
      on: 'active',
      off: 'off',
      modes: [
        { value: 'shadow', label: 'Shadow: log only' },
        { value: 'active', label: 'Active: deny and advise' },
      ],
    },
    whenUnset: { state: 'depends', note: 'Off unless the provider profile sets rescue.mode.' },
    effects: [
      sends('on', 'The failing command and its error line are sent to the advisor model.', 'active'),
      blocks('on', 'Repeated failing checks are denied until a consultation of the advisor succeeds or a check passes; after three denials the next attempt goes through and the gate stays released for the session, and once the consultation limit is used up and the same failure reaches the threshold once more, every check run is denied for good unless the gate was already released.', 'active'),
      costs('on', 'Each consultation is a claude call on your own login, with opus by default.', 'active'),
    ],
    surface: 'session',
    // scripts/provider/provider-worker.cjs registers the rescue hooks in the settings of each worker.
    needs: [{ kind: 'feature', anyOf: ['provider-workers'] }],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'provider-proxy',
    group: 'models',
    title: 'Local proxy for provider requests',
    summary: 'Pass provider requests through a small local server that queues, retries and translates them.',
    switch: {
      kind: 'manual',
      howTo: 'Start it with node scripts/provider/provider-proxy.mjs start; only the account and Copilot launchers start it for you.',
    },
    whenUnset: OFF,
    effects: [
      runs('on', 'The proxy runs as a detached server that listens on 127.0.0.1.'),
      sends('on', 'Conversations of provider sessions pass through the proxy to the upstream address of their profile.'),
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'provider-workers',
    group: 'models',
    title: 'Sessions and workers on a provider',
    summary: 'Start sessions and team workers on a model provider you set up in a provider profile.',
    switch: {
      kind: 'manual',
      howTo: 'Set up a provider profile, then run scripts/provider/provider-launch.cjs or provider-team.cjs, not plain omc team.',
    },
    whenUnset: OFF,
    effects: [
      sends('on', 'The work and code of each worker go to the base URL of its provider profile.'),
      blocks('on', 'A guard refuses some commands such as git push, and workers cannot ask the user questions.'),
    ],
    surface: 'both',
    needs: [],
    docs: 'docs/PROVIDER-WORKERS.md',
  },
  {
    id: 'external-models',
    group: 'models',
    title: 'Default models of outside workers',
    summary: 'Choose the default model for Codex, Gemini, Grok, Cursor and similar workers in an OMC team.',
    switch: {
      kind: 'manual',
      howTo: 'Set externalModels.defaults in omc.jsonc, or the OMC_EXTERNAL_MODELS_DEFAULT_<PROVIDER>_MODEL variables.',
    },
    whenUnset: OFF,
    effects: [
      sends('on', 'Work sent to Codex, Gemini, Antigravity, Grok, Cursor or opencode is answered by that provider.'),
      runs('on', 'Each such call starts the provider CLI as a child process.'),
    ],
    surface: 'cli',
    needs: [{ kind: 'program', anyOf: ['codex', 'gemini', 'agy', 'grok', 'cursor-agent', 'opencode'] }],
    docs: 'docs/schemas/omc.schema.json',
  },
  {
    id: 'agent-models',
    group: 'models',
    title: 'Model for each agent',
    summary: 'Choose which Claude model each helper agent uses, such as the planner or the executor.',
    switch: {
      kind: 'manual',
      howTo: 'Set agents.<name>.model in omc.jsonc. The panel shows the value; it does not write it.',
    },
    whenUnset: OFF,
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/GETTING-STARTED.md',
  },
  {
    id: 'company-context',
    group: 'models',
    title: 'Ask your company\'s knowledge tool',
    summary: 'Let four planning and long-run skills send a task summary to a tool of your company and use its answer.',
    switch: {
      kind: 'manual',
      howTo: 'Set companyContext.tool and companyContext.onError in omc.jsonc.',
    },
    whenUnset: OFF,
    effects: [
      sends('on', 'The skills send a query that summarises the task to the configured company tool.'),
      blocks('on', 'With companyContext.onError set to fail, a failed call stops the skill step.'),
    ],
    surface: 'session',
    needs: [{ kind: 'config', file: 'omc-jsonc', path: 'companyContext.tool' }],
    docs: 'docs/company-context-interface.md',
  },
];

const settings: SettingEntry[] = [
  {
    kind: 'option',
    name: 'OMC_ADVISOR_STOP',
    feature: 'advisor',
    title: 'Show serious problems, hold nothing',
    summary: 'A serious problem found by a review is shown when Claude stops, and Claude is not held back.',
    switch: { kind: 'env', env: 'OMC_ADVISOR_STOP', on: 'note', off: 'block' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'off',
        text: 'Without note, an advisor blocker holds one Stop of the session.',
      },
    ],
  },
  {
    kind: 'option',
    name: 'OMC_PROVIDER_DENIAL_NOTICE',
    feature: 'provider-workers',
    title: 'Name refused tools in provider results',
    summary: 'Show in a provider job\'s result which tools the worker may have been refused.',
    switch: { kind: 'env', env: 'OMC_PROVIDER_DENIAL_NOTICE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
  },
  // Advisor (feature advisor).
  val('OMC_ADVISOR_EVERY_MIN', 'advisor'),
  val('OMC_ADVISOR_EVERY_TOOLS', 'advisor'),
  val('OMC_ADVISOR_MODEL', 'advisor'),
  val('OMC_ADVISOR_MAX_USD', 'advisor'),
  {
    kind: 'option',
    name: 'OMC_ADVISOR_SESSION_MAX_USD',
    feature: 'advisor',
    title: 'Spending limit for the reviews',
    summary: 'Start no review that could take a session\'s review costs over the US dollar amount you set.',
    switch: {
      kind: 'manual',
      env: 'OMC_ADVISOR_SESSION_MAX_USD',
      howTo: 'Set it to a positive number of USD in the environment. Unset, the advisor has no session cap.',
    },
    whenUnset: { state: 'depends', note: 'No session cap unless set.' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        text: 'A review starts only while session spend plus the reserved OMC_ADVISOR_MAX_USD (default 0.25) fits this cap. A positive cap below the reserve turns the advisor off; 0 or an invalid value means no cap.',
      },
    ],
  },
  val('OMC_ADVISOR_CLAUDE_BIN', 'advisor'),

  // GitHub Copilot models for workers (feature copilot-gateway).
  val('OMC_COPILOT_PYTHON', 'copilot-gateway'),

  // Codex discovery and the external model defaults.
  val('OMC_CODEX_DISCOVERY_TIMEOUT_MS', 'codex-discovery'),
  val('OMC_CODEX_DEFAULT_MODEL', 'external-models'),

  // Offload (feature tools-offload, which lives in tool-groups.ts).
  {
    kind: 'option',
    name: 'OMC_OFFLOAD_PROFILE',
    feature: 'tools-offload',
    title: 'Provider profile for these jobs',
    summary: 'Name the provider profile whose cheaper model does the reading jobs.',
    switch: {
      kind: 'manual',
      env: 'OMC_OFFLOAD_PROFILE',
      howTo: 'Set it to a profile name from providers.jsonc. Unset, the profile the provider tools choose is used.',
    },
    whenUnset: { state: 'depends', note: 'The profile the provider tools choose, unless set.' },
    effects: [],
  },

  // Jev (feature jev).
  val('OMC_JEV_PROFILE', JEV_FEATURE),
  val('OMC_JEV_ENDPOINT', JEV_FEATURE),
  val('OMC_JEV_MODEL', JEV_FEATURE),
  val('OMC_JEV_TIMEOUT_MS', JEV_FEATURE),
  val('OMC_JEV_EXCERPT_CHARS', JEV_FEATURE),
  val('OMC_JEV_MAX_REQUESTS', JEV_FEATURE),
  val('OMC_JEV_MAX_RPM', JEV_FEATURE),
  // Read by the omc commands too: the off-record markers are kept in this directory (feature off-record), so a command sees them.
  { kind: 'value', name: 'OMC_JEV_LOG_DIR', feature: 'off-record', readByOmc: true },
  val('OMC_JEV_LOG_MAX_MB', JEV_FEATURE),
  val('OMC_JEV_BREAKER_DIR', JEV_FEATURE),
  val('OMC_JEV_SESSION_STARTER', JEV_FEATURE),
  val('OMC_JEV_COMPACT_PRIVATE_PATHS', JEV_FEATURE),
  val('OMC_JEV_MASK_PROSE_WORDS', JEV_FEATURE),
  val('OMC_JEV_MASK_PROSE_LINKS', JEV_FEATURE),
  val('OMC_JEV_LOOP_RELEASE_TEXT', JEV_FEATURE),
  val('OMC_JEV_LOCAL_MODEL', JEV_FEATURE),
  val('OMC_JEV_LOCAL_BACKEND', JEV_FEATURE),
  val('OMC_JEV_GUARD_MIN_TIMEOUT_S', JEV_FEATURE),
  val('OMC_JEV_ENDPOINT_PROFILE', JEV_FEATURE),
  val('OMC_JEV_FALLBACK_PROFILE', JEV_FEATURE),
  val('OMC_JEV_GUARD_PROJECT_DIRS', JEV_FEATURE),
  val('OMC_JEV_MAX_EFFORT', JEV_FEATURE),
  val('OMC_JEV_DENIAL_K', JEV_FEATURE),
  val('OMC_JEV_DENIAL_WINDOW_S', JEV_FEATURE),
  val('OMC_JEV_DENIAL_SESSION_MAX', JEV_FEATURE),
  val('OMC_JEV_DENIAL_LOCK_MS', JEV_FEATURE),
  val('OMC_JEV_DENIAL_LOCK_ATTEMPTS', JEV_FEATURE),
  val('OMC_JEV_POOL_MAX_SESSIONS', JEV_FEATURE),
  val('OMC_JEV_POOL_MAX_AGENTS', JEV_FEATURE),
  val('OMC_JEV_POOL_SESSION_COUNTER', JEV_FEATURE),
  val('OMC_JEV_POINTER_EXPAND_DIRS', JEV_FEATURE),
  val('OMC_JEV_POINTER_EXPAND_SECRET_DIRS', JEV_FEATURE),
  val('OMC_JEV_LOOP_WARNING_THRESHOLD', JEV_FEATURE),
  val('OMC_JEV_LOOP_WARNING_WINDOW', JEV_FEATURE),
  val('OMC_JEV_LOOP_WARNING_CYCLE_REPEATS', JEV_FEATURE),
  val('OMC_JEV_LOOP_WARNING_STATE_DAYS', JEV_FEATURE),
  val('OMC_JEV_LOOP_WARNING_MCP_SUFFIXES', JEV_FEATURE),
  val('OMC_JEV_LOOP_WARNING_STATE_DIR', JEV_FEATURE),
  val('OMC_JEV_HANDOFF_WARN_MIB', JEV_FEATURE),
  val('OMC_JEV_HANDOFF_STEP_MIB', JEV_FEATURE),
  val('OMC_JEV_HANDOFF_FILE', JEV_FEATURE),
  val('OMC_JEV_HANDOFF_MARKER', JEV_FEATURE),
  val('OMC_JEV_HANDOFF_COMMAND', JEV_FEATURE),
  val('OMC_JEV_FAILURE_SERIES_NUDGE', JEV_FEATURE),
  val('OMC_JEV_FAILURE_SERIES_FINAL', JEV_FEATURE),
  val('OMC_JEV_STOP_FAILURE_MAX_B', JEV_FEATURE),
  val('OMC_JEV_STOP_FAILURE_DIR', JEV_FEATURE),
  opt('OMC_JEV_QUIET', JEV_FEATURE, 'Silence Jev warnings', 'Hides activation, settings and masking warnings; circuit-open and failed-call lines still print.'),
  {
    kind: 'option',
    name: 'OMC_JEV_PLAN_MODE',
    feature: JEV_FEATURE,
    title: 'Jev in plan mode',
    summary: 'Limits Jev while Claude Code is in plan mode. Unset, Jev works there as everywhere else.',
    switch: {
      kind: 'env',
      env: 'OMC_JEV_PLAN_MODE',
      on: 'shadow',
      off: 'off',
      modes: [
        { value: 'shadow', label: 'Shadow: asked, the default decides' },
        { value: 'off', label: 'Off: not asked in plan mode' },
      ],
    },
    whenUnset: { state: 'depends', note: 'Unset, plan mode changes nothing; points follow OMC_JEV.' },
    effects: [sends('on', 'In plan mode the opted-in points still send their state to Jev, in shadow.', 'shadow')],
  },
  opt('OMC_JEV_LOG_CONTEXT', JEV_FEATURE, 'Add call ids to Jev logs', 'Adds the ids of the session, tool call and request to each Jev log line.'),
  opt('OMC_JEV_STATE_OMIT_IDS', JEV_FEATURE, 'Send less session data to Jev', 'Drops the session id from the loop question and the folder from the code-simplifying one.', [
    less('on', 'The session id and the working directory are left out of the loop and simplifier states that Jev reads.'),
  ]),
  opt('OMC_JEV_ROW_TELEMETRY', JEV_FEATURE, 'Add sizes and tokens to Jev logs', 'Adds text sizes and token counts to each Jev log line.'),
  opt('OMC_JEV_BREAKER', JEV_FEATURE, 'Pause Jev everywhere when it fails', 'When Jev fails, all sessions on this computer stop asking it for a while and use OMC\'s rules.', [
    writes('on', 'Writes the shared breaker state into the Jev state directory.'),
  ]),
  opt('OMC_JEV_BREAKER_TIMEOUT_LOW', JEV_FEATURE, 'Pause only the minor Jev questions', 'Needs OMC_JEV_BREAKER=1. Missing replies to minor questions no longer pause the important ones.', [
    writes('on', 'With OMC_JEV_BREAKER=1, each opening of the breaker is logged as a file under the breaker directory.'),
  ]),
  opt('OMC_JEV_DIAG', JEV_FEATURE, 'Log each Jev request separately', 'Writes one line per Jev request to a separate file: sent, held back or failed.', [
    writes('on', 'Writes a diagnostic row for each Jev call to diag.jsonl in the Jev log directory.'),
  ]),
  opt('OMC_JEV_SESSION_STRICT', JEV_FEATURE, 'Read the OMC_JEV list strictly', 'Strict OMC_JEV reading: off in any case switches off, last entry of a name wins, unknown suffixes ignored.'),
  opt('OMC_JEV_MASK_PROSE', JEV_FEATURE, 'Mask secrets written in prose', 'Hides passwords, tokens and PINs with a digit in them, written in plain sentences, before Jev gets text.', [
    removes('off', 'Off, a password or PIN written in prose reaches Jev unmasked.'),
  ]),
  opt('OMC_JEV_APPLIED_LOG', JEV_FEATURE, 'Log what Jev changed', 'Records each decision that an active Jev answer changed.', [
    writes('on', 'Appends each applied Jev change to applied.jsonl in the Jev log directory.'),
  ]),
  {
    kind: 'option',
    name: 'OMC_JEV_CHECKPOINT',
    feature: JEV_FEATURE,
    title: 'Remind Claude of its current work',
    summary: 'Saves the last request, action and files when a conversation is shortened, and restores them after.',
    switch: { kind: 'env', env: 'OMC_JEV_CHECKPOINT', on: 'active', off: 'off' },
    whenUnset: OFF,
    effects: [less('off', 'Without active, no current-work block is saved, and the restore stays at 1200 characters.'), writes('on', 'Writes the last user message, last tool call and recent file paths, masked, into the compaction checkpoint.')],
  },
  opt('OMC_JEV_LEARNER_HINT', JEV_FEATURE, 'Hint to save what was learned', 'Needs learner-extraction:active in OMC_JEV; suggests saving a lesson if Jev scores it 0.8+, once per session.', [
    writes('on', 'With learner-extraction active, the hint is recorded as a marker in the session state, so it shows once per session.'),
  ]),
  opt('OMC_JEV_LOOP_RELEASE_ONLY', JEV_FEATURE, 'Jev allows one stop, not the end', 'Jev\'s "task complete" lets Claude stop once and does not end the Ralph or autopilot mode.'),
  opt('OMC_JEV_STOP_PROGRESS', JEV_FEATURE, 'Let a stuck ultragoal stop', 'Releases an ultragoal Stop at the 7th one without progress (not in provider workers) or on a declared blocker.', [
    removes('on', 'The ultragoal Stop is released on a BLOCKED declaration, on a human-blocked classification, and after blocks without progress.'),
    blocks('on', 'With OMC_ULTRAGOAL_ASK_GUARD=1, the guard refuses questions to you from the main session during an ultragoal run unless a recorded blocker allows one.'),
  ]),
  opt('OMC_JEV_STOP_BACKGROUND_WAIT', JEV_FEATURE, 'Stop while background work runs', 'With OMC_JEV_STOP_PROGRESS, releases an ultragoal Stop that waits on background work, without counting it.', [
    removes('on', 'With OMC_JEV_STOP_PROGRESS, an ultragoal Stop while the session waits on background work is released and not counted as a block.'),
  ]),
  opt('OMC_JEV_STOP_CONTEXT_OUTPUT', JEV_FEATURE, 'Ultragoal stop text as context', 'Puts the ultragoal stop text into additional context instead of the reason field.'),
  opt('OMC_JEV_STOP_FAILURE', JEV_FEATURE, 'Record API errors that end a turn', 'Records the API error that ended Claude\'s turn, with the end of the last reply.', [
    writes('on', 'Writes error.json with the error, details and end of the last reply (300 characters each), and a row in errors.jsonl.'),
  ]),
  {
    kind: 'option',
    name: 'OMC_JEV_FAILURE_SERIES',
    feature: JEV_FEATURE,
    title: 'Repeated failure nudges',
    summary: 'Adds a nudge when one tool keeps failing with the same error, and escalates at the final count.',
    switch: { kind: 'env', env: 'OMC_JEV_FAILURE_SERIES', on: '1', off: '0' },
    whenUnset: { state: 'on' },
    effects: [less('off', 'Off, the repeated-failure nudge and its final escalation are not added to the guidance Claude reads.'), removes('off', 'Off with OMC_LOOP_GUARD=stop, a failed series no longer marks its call to be refused.')],
  },
  opt('OMC_JEV_GUARD', JEV_FEATURE, 'Jev delivery guard', 'Warns when the model or effort that Jev picks may not reach an agent.', [
    runs('on', 'Only while model-routing is active, a detached check runs at most once a day and reads the last 24 hours of session transcripts.'),
    writes('on', 'Keeps the delivery state under .omc in the Claude config directory, not in the project.'),
  ]),
  opt('OMC_JEV_GUARD_EFFORT', JEV_FEATURE, 'Delivery guard: effort check', 'Checks that the effort set for a call matches what Jev chose.'),
  opt('OMC_JEV_GUARD_TIMEOUTS_ALARM', JEV_FEATURE, 'Delivery guard: slow Jev alarm', 'Alarm on frequent Jev timeouts; needs OMC_JEV_GUARD, OMC_JEV_BREAKER and OMC_JEV_BREAKER_TIMEOUT_LOW.'),
  opt('OMC_JEV_GUARD_BLIND_ALARM', JEV_FEATURE, 'Delivery guard: no agents found', 'Raises an alarm when the guard cannot see the agents it checks.'),
  opt('OMC_JEV_GUARD_USE_MARKER', JEV_FEATURE, 'Delivery guard: skip use markers', 'Skips use-marker calls in the guard; needs the marker, applied log and log context switches on.', [
    writes('on', 'With OMC_JEV_APPLIED_LOG=1, each applied use marker is logged to applied.jsonl.'),
  ]),
  opt('OMC_JEV_MAX_EFFORT_ALWAYS', JEV_FEATURE, 'Cap explicit effort on agent calls', 'Lowers an explicit agent-call effort to OMC_JEV_MAX_EFFORT; no change while that cap is max (default).'),
  opt('OMC_JEV_DENIAL_COUNTER', JEV_FEATURE, 'Count repeated refusals', 'Counts the repeated denials of each guard, so the same refusal escalates.', [
    writes('on', 'Keeps denial counts in the session state folder and logs fired actions to denials.jsonl in the Jev log directory.'),
  ]),
  opt('OMC_JEV_DENIAL_RELEASE', JEV_FEATURE, 'Give way after 20 /goal refusals', 'Needs OMC_JEV_DENIAL_COUNTER. From the 20th refusal over a different /goal, the main session\'s tools pass.', [
    removes('on', 'From the session ceiling (default 20 denials), the ultragoal /goal refusal stays released for the rest of the session.'),
  ]),
  opt('OMC_JEV_DENIAL_TEXTS', JEV_FEATURE, 'Ending text for a refused call', 'Adds a BLOCKED way out to /goal and agent-type refusals; the /goal one drops the activate step.', [
    less('on', 'The agent-type refusal adds a BLOCKED instruction after choose another agent type; the /goal refusal ends with it instead of the activate and bypass steps.'),
  ]),
  opt('OMC_JEV_POOL', JEV_FEATURE, 'Limit on agents running at once', 'Counts running agents. Refuses new ones only above the limit you set; without a limit it just logs.', [
    blocks('on', 'With OMC_JEV_POOL_MAX_AGENTS set, a new agent call over that limit is refused; the session limit is enforced only by the session launcher.'),
    writes('on', 'Writes its reservations and pool.jsonl, with a row per agent call, into the Jev log directory.'),
  ]),
  opt('OMC_JEV_MODEL_ROUTING_CONTEXT', JEV_FEATURE, 'Routing sees the last user message', 'Adds the call description and the last user message to what Jev sees for model routing.', [
    sends('on', 'The last user message of the parent session and the call description are sent to Jev.'),
  ]),
  opt('OMC_JEV_MODEL_ROUTING_ALL_AGENTS', JEV_FEATURE, 'Routing asks for calls with no model', 'Asks Jev about agent calls that name no model, so Jev can set one.', [
    sends('on', 'Agent calls that name no model are sent to Jev for a routing answer.'),
  ]),
  opt('OMC_JEV_MODEL_ROUTING_NAMED_MODELS', JEV_FEATURE, 'Routing asks for named models', 'Asks Jev about calls naming a model besides haiku, sonnet, opus; in active mode Jev\'s answer replaces it.', [
    sends('on', 'Calls whose model, from the call or the agent definition, is not haiku, sonnet or opus are sent to Jev.'),
  ]),
  opt('OMC_JEV_MODEL_ROUTING_HINTS', JEV_FEATURE, 'Routing hints for long simple work', 'Tells Jev how to rate long mechanical tasks when it picks a model and effort.'),
  opt('OMC_JEV_MODEL_ROUTING_DATA_NOTE', JEV_FEATURE, 'Ignore orders inside the task text', 'Tells Jev that phrases such as "use opus" inside a task are not orders when it rates effort.'),
  opt('OMC_JEV_MODEL_ROUTING_FABLE', JEV_FEATURE, 'Allow the fable model', 'Lets Jev choose the fable model for agent calls.', [
    costs('on', 'Jev may choose fable, which the bundled price table lists above Opus: 8 to 10 USD input and 40 to 50 USD output per million tokens, against 4 and 20 for Opus 5-6.'),
  ]),
  opt('OMC_JEV_MODEL_ROUTING_MARKER', JEV_FEATURE, 'Model marker in the prompt', 'Lets a first line such as "use fable" pin the model of one agent call.', [
    costs('on', 'A first line "use fable" pins the fable model, which the bundled price table lists above Opus.'),
    less('on', 'The marker line is removed from the prompt the agent receives.'),
    writes('on', 'Each use of a marker is logged to overrides.jsonl in the Jev log directory.'),
  ]),
  opt('OMC_JEV_POINTER_EXPAND', JEV_FEATURE, 'Send referenced Markdown to Jev', 'With model-routing on, sends Jev the head of a .md file named in a short agent prompt, from folders you allow.', [
    sends('on', 'The head (up to 8000 characters) of a .md file that a prompt under 600 characters names by absolute path is sent to Jev, only from folders in OMC_JEV_POINTER_EXPAND_DIRS (none by default) or the working folder with OMC_JEV_POINTER_EXPAND_CWD=1.'),
  ]),
  opt('OMC_JEV_POINTER_EXPAND_CWD', JEV_FEATURE, 'Include the working folder', 'Lets Markdown files from the session\'s working folder go to Jev, without listing the folder.', [
    sends('on', 'Markdown files under the working folder that a task names may be read and sent to Jev.'),
  ]),
  opt('OMC_JEV_CRITICAL_THRESHOLD_ONLY', JEV_FEATURE, 'Strongest warning only at the limit', 'Below the critical limit, Jev can cause only the milder warning about a full conversation.', [
    less('on', 'A Jev stale answer below the critical threshold stays a warning, so Claude gets the softer message instead of the compact prompt.'),
  ]),
  opt('OMC_JEV_LOOP_WARNING', JEV_FEATURE, 'Warn on repeated tool calls', 'Warns when the same tool call repeats in a loop, and records each warning.', [
    writes('on', 'Writes loop warnings and their state into the tool-loop state directory.'),
  ]),
  opt('OMC_JEV_SIMPLIFIER_APPLY', JEV_FEATURE, 'Let Jev skip the simplify reminder', 'With codeSimplifier.enabled and simplifier-trigger:active, skips the reminder when Jev doubts it helps.', [
    less('on', 'With codeSimplifier.enabled and an active simplifier-trigger point, a change Jev scores below 0.5 gets no simplify reminder.'),
  ]),
  {
    kind: 'option',
    name: 'OMC_JEV_SESSION_MODE',
    feature: JEV_FEATURE,
    title: 'Mode of a launched Jev session',
    summary: 'Sets how a launched session asks Jev: shadow, active or off; unset, OMC_JEV decides, else shadow.',
    switch: {
      kind: 'env',
      env: 'OMC_JEV_SESSION_MODE',
      on: 'active',
      off: 'off',
      modes: [
        { value: 'shadow', label: 'Shadow: Jev is asked, the default decides' },
        { value: 'active', label: 'Active: Jev decides' },
      ],
    },
    whenUnset: { state: 'depends', note: 'Shadow unless the session starts with another mode.' },
    effects: [sends('on', 'The launcher sends the session brief to Jev in shadow and in active mode, even when OMC_JEV names no point.')],
  },
  opt('OMC_JEV_SESSION_PROVIDER', JEV_FEATURE, 'Provider in Jev session logs', 'Adds the provider name to each row of the Jev session log.'),
  opt('OMC_JEV_HANDOFF', JEV_FEATURE, 'Large-session handoff', 'From a 20 MiB transcript, warns to hand over; after the takeover line, main session tool calls are refused.', [
    blocks('on', 'Over 25 MiB with an active ultragoal, only handoff tools pass; after the takeover line, main session tool calls are refused.'),
    removes('on', 'Over 25 MiB, handoff tools and subagent calls pass the /goal guard that would otherwise refuse them.'),
    writes('on', 'Keeps the handoff state and its warning counts in the session state directory.'),
  ]),
  opt('OMC_JEV_HANDOFF_STRICT', JEV_FEATURE, 'Strict handoff command reading', 'Accepts only a plain launcher command with the four known arguments in a handoff.', [
    blocks('on', 'In handoff mode a Bash command with shell operators, globs or other arguments is refused.'),
  ]),
  opt('OMC_JEV_PROGRESS_SINGULAR_TESTS', JEV_FEATURE, 'Count "test" in progress lines', 'Also reads a singular "test" as a test summary in the progress check.'),

  // Jev, ONNX local server (feature jev-onnx).
  val('OMC_JEV_ONNX_THREADS', 'jev-onnx'),
  val('OMC_JEV_ONNX_MAX_LOADED', 'jev-onnx'),
  val('OMC_JEV_ONNX_MAX_CHARS', 'jev-onnx'),

  // Show code to the workers' advisor (feature provider-advisor-input).
  opt('OMC_PROVIDER_ADVISOR_JOURNAL', 'provider-advisor-input', 'Keep a log of the advice', 'Save the advisor\'s answers and their cost for 30 days. Calls without a reason are refused.', [
    writes('on', 'Writes the advice text of each advisor call into the advisor journal; text older than 30 days is removed at a later call or by purge.'),
    blocks('on', 'An advisor call without an event exits with code 2 and gives no advice.'),
  ]),
  val('OMC_PROVIDER_ADVISOR_EVENT', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_LOG_FILE', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_LIMIT', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_LIMIT_FILE', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_LIMIT_PER_TASK', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_TOP_SLOTS', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_PROTOCOL', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_MODEL', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_CLAUDE_BIN', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_COMMAND', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_ROLE_FILE', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_TIMEOUT_MS', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_DIFF_BASE', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_CAP_INPUT', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_CAP_FILE', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_CAP_FILE_COUNT', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_CAP_DIFF_FILE', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_CAP_MATERIAL_HEAD', 'provider-advisor-input'),
  val('OMC_PROVIDER_ADVISOR_CAP_ADVICE', 'provider-advisor-input'),

  // Provider agent roles (feature provider-agent-roles). OMC_PROVIDER_AGENT_ROLES is internal.
  val('OMC_PROVIDER_STATE_DIR', 'provider-agent-roles'),
  val('OMC_PROVIDER_ROLES', 'provider-agent-roles'),
  val('OMC_PROVIDER_POOL_DIR', 'provider-agent-roles'),

  // Size limits of provider models (feature provider-model-catalog).
  opt('OMC_PROVIDER_MODEL_CATALOG_REFRESH', 'provider-model-catalog', 'Refresh the list of model sizes', 'Download the current model list from models.dev in the background.', [
    runs('on', 'A detached process downloads the model list from the registry address.'),
    writes('on', 'Stores the downloaded model list in the provider state directory.'),
  ]),
  val('OMC_PROVIDER_MODEL_CATALOG_URL', 'provider-model-catalog'),
  val('OMC_PROVIDER_MODEL_PREFIXES', 'provider-model-catalog'),

  // Provider proxy (feature provider-proxy). These are read as OMC_PROVIDER_PROXY_<NAME> (provider-proxy.mjs ENV_PREFIX).
  val('OMC_PROVIDER_PROXY_PROFILE', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_API_KEY_COMMAND', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_PORT', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_MAX_CONCURRENCY', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_IDLE_TIMEOUT', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_RETRY_MAX_ATTEMPTS', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_MAX_BODY_BYTES', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_CONNECT_TIMEOUT_MS', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_LOG_MAX_BYTES', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_CLIENT_TOKEN', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_NON_RETRYABLE_PATTERNS', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_RECORD_HEADERS_FILE', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_DIR', 'provider-proxy'),
  val('OMC_PROVIDER_PROXY_UPSTREAM', 'provider-proxy'),

  // Sessions and workers on a provider (feature provider-workers).
  opt('OMC_PROVIDER_CATALOG_AUTO_UPDATE', 'provider-workers', 'Update the provider catalog', 'Download your shared list of providers in the background from the address you set.', [
    runs('on', 'A detached process downloads the provider catalog from its address.'),
    writes('on', 'Stores the downloaded provider catalog in the provider state directory.'),
  ]),
  val('OMC_PROVIDER_CATALOG_URL', 'provider-workers'),
  val('OMC_PROVIDER_PROFILE', 'provider-workers'),
  val('OMC_PROVIDER_PROFILES_FILE', 'provider-workers'),
  val('OMC_PROVIDER_MANAGED_SETTINGS_FILE', 'provider-workers'),
  val('OMC_PROVIDER_FILE_ROOT', 'provider-workers'),
  val('OMC_PROVIDER_SHIM_DIR', 'provider-workers'),
  val('OMC_PROVIDER_BASE_URL', 'provider-workers'),
  val('OMC_PROVIDER_CLAUDE_BIN', 'provider-workers'),
  val('OMC_PROVIDER_QUOTA_URL', 'provider-workers'),
  val('OMC_PROVIDER_ROUTER', 'provider-workers'),
  val('OMC_PROVIDER_VISION', 'provider-workers'),
  val('OMC_PROVIDER_TOOL_SHIM', 'provider-workers'),
  val('OMC_PROVIDER_WORKER_MODEL', 'provider-workers'),
  val('OMC_PROVIDER_TASK_MODEL', 'provider-workers'),
  val('OMC_PROVIDER_MAX_SESSIONS', 'provider-workers'),
  val('OMC_PROVIDER_MAX_TOOL_CALLS', 'provider-workers'),
  val('OMC_PROVIDER_STOP_KILL_MS', 'provider-workers'),
  val('OMC_PROVIDER_TASK_LOG', 'provider-workers'),
  val('OMC_PROVIDER_TASK_LOG_ROTATE_BYTES', 'provider-workers'),

  // Per-agent models and company context (config keys, features agent-models and company-context).
  val('omc-jsonc:agents.executor.model', 'agent-models'),
  val('omc-jsonc:agents.explore.model', 'agent-models'),
  val('omc-jsonc:agents.gitMaster.model', 'agent-models'),
  val('omc-jsonc:agents.omc.model', 'agent-models'),
  val('omc-jsonc:agents.planner.model', 'agent-models'),
  val('omc-jsonc:agents.qaTester.model', 'agent-models'),
  val('omc-jsonc:agents.scientist.model', 'agent-models'),
  val('omc-jsonc:agents.securityReviewer.model', 'agent-models'),
  val('omc-jsonc:agents.testEngineer.model', 'agent-models'),
  val('omc-jsonc:agents.tracer.model', 'agent-models'),
  val('omc-jsonc:agents.verifier.model', 'agent-models'),
  val('omc-jsonc:agents.writer.model', 'agent-models'),
  val('omc-jsonc:companyContext.tool', 'company-context'),
  val('omc-jsonc:companyContext.onError', 'company-context'),
];

const group: GroupFile = {
  features,
  settings,
  internal: [
    { name: 'OMC_JEV_HOOK_DEADLINE', reason: 'Set by the hook script (jev-shadow.mjs) for each resolver it starts, to the time the hook kills it; not a setting.' },
    { name: 'OMC_JEV_INTENT_APPLY', reason: 'The intent point is retired; the variable only prints a warning and has no effect.' },
    { name: 'OMC_JEV_TESTING_FORCE_LATE_ERROR', reason: 'Test-only switch that forces an error after Jev routing, for the error path test.' },
    { name: 'OMC_PROVIDER', reason: 'Marks a provider process; the provider launcher sets it for its sessions.' },
    { name: 'OMC_PROVIDER_SETTINGS_FILE', reason: 'Set by the provider launcher for a nested claude process; the user does not set it.' },
    { name: 'OMC_PROVIDER_GUARD', reason: 'JSON the launcher writes for the guard, built from the profile; not a setting.' },
    { name: 'OMC_PROVIDER_TASK_ID', reason: 'Set per task by the provider runner to key the rescue state of that task.' },
    { name: 'OMC_PROVIDER_TASK_NOW', reason: 'Test-only clock for the grace period of a provider task (provider-task.cjs); the code says it lets tests skip waiting.' },
    { name: 'OMC_PROVIDER_TASK_OMC_BIN', reason: 'Test-only fake omc binary for the provider task runner (provider-task.cjs).' },
    { name: 'OMC_PROVIDER_TASK_RESULT_MODULE', reason: 'Test-only injected result module for the provider task runner (provider-task.cjs).' },
    { name: 'OMC_PROVIDER_TASK_LOCK_LIMIT_MS', reason: 'Test-only lock limit for the provider task runner (provider-task.cjs).' },
    { name: 'OMC_PROVIDER_FILE_ROOT_REAL', reason: 'Canonical task root that settings.cjs pins for the bash guard; the launcher writes it, the user does not set it.' },
    { name: 'OMC_PROVIDER_API_KEY_FILE', reason: 'Test-only key file, read only together with a loopback base URL.' },
    { name: 'OMC_PROVIDER_PROXY_TEST_UPSTREAM', reason: 'Test-only upstream address for the proxy tests.' },
    { name: 'OMC_PROVIDER_AGENT_ROLES', reason: 'Set to 1 by the provider launcher (settings.cjs) when the account pool is enabled and an account lists roles; the user sets the roles, not this variable.' },
  ],
};

export default group;
