/**
 * Sessions and diagnostics: checkpoints, recovery, transcripts, journals, hook timing and the settings of the hooks.
 */

import type { FeatureEntry, GroupFile, SettingEntry } from '../types.js';
import { retiredReason } from '../retired-reason.js';

const features: FeatureEntry[] = [
  {
    id: 'native-first',
    group: 'sessions',
    title: 'Prefer native commands',
    summary: 'Adds one reminder to a top-level session to use the native commands for plain requests.',
    switch: { kind: 'env', env: 'OMC_NATIVE_FIRST', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'auto-checkpoint',
    group: 'sessions',
    title: 'Automatic checkpoints',
    summary: 'Save restore points of the working tree during each turn.',
    switch: { kind: 'env', env: 'OMC_AUTO_CHECKPOINT', on: '1', off: '0' },
    whenUnset: {
      state: 'depends',
      note: 'On in a git repository whose root is not your home folder or a folder above it. Off outside git.',
    },
    reader: 'AUTO_CHECKPOINT',
    effects: [
      {
        kind: 'git-or-github',
        when: 'on',
        text: 'Checkpoints are stored as refs/omc, and git push --mirror also sends them.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Outside git, checkpoints go to a shadow repository in the OMC state folder.',
      },
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'No restore point is saved before a turn.',
      },
    ],
    surface: 'both',
    needs: [{ kind: 'program', anyOf: ['git'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'recover',
    group: 'sessions',
    title: 'Interrupted session recovery',
    summary: 'Plugin only: record sessions so omc recover can resume the interrupted ones; resumed ones cost tokens.',
    switch: { kind: 'env', env: 'OMC_RECOVER', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each turn start and the host of each session are recorded under the OMC state folder.',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'omc recover resume and omc recover auto start claude sessions in tmux for the interrupted ones.',
      },
      {
        kind: 'costs-money',
        when: 'on',
        text: 'Each resumed session is prompted to continue and spends your quota or API credit.',
      },
    ],
    surface: 'both',
    needs: [],
    docs: 'docs/RECOVER.md',
  },
  {
    id: 'session-archive',
    group: 'sessions',
    title: 'Archive session transcripts',
    summary: 'Copy session transcripts to the OMC archive before the host cleans them up.',
    switch: { kind: 'env', env: 'OMC_SESSION_ARCHIVE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Copies of the transcripts the host is about to delete are written to the OMC archive.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'session-resources',
    group: 'sessions',
    title: 'Session transcripts as resources',
    summary: 'Expose the recent session transcripts of this project as MCP resources.',
    switch: { kind: 'env', env: 'OMC_SESSION_RESOURCES', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/TOOLS.md',
  },
  {
    id: 'event-ledger',
    group: 'sessions',
    title: 'Notification event ledger',
    summary: 'Record each delivered notification, so a retry does not send it a second time.',
    switch: { kind: 'env', env: 'OMC_EVENT_LEDGER', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each delivered event is recorded in a daily ledger file under the state folder.',
      },
    ],
    surface: 'both',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'crash-log',
    group: 'sessions',
    title: 'Crash journal',
    summary: 'Record hook, MCP and CLI failures in a local journal that omc crash reads.',
    switch: { kind: 'env', env: 'OMC_CRASH_LOG', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Failure rows with command output and paths are written to a local journal file.',
      },
      {
        kind: 'sends-data',
        when: 'on',
        text: 'With OMC_CRASH_SENTRY_DSN set, a sanitized report of each unsent crash is sent to that Sentry project.',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'With OMC_CRASH_SENTRY_DSN set, session start runs a background process that sends the reports.',
      },
    ],
    surface: 'both',
    needs: [],
    docs: 'docs/REFERENCE.md#crash-journal-opt-in',
  },
  {
    id: 'tool-error-trace',
    group: 'sessions',
    title: 'Tool error class in the trace',
    summary: 'Record the class of each failed tool call in the session trace.',
    switch: { kind: 'env', env: 'OMC_TOOL_ERROR_TRACE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'One tool_error event per failed tool call is written to the session replay file.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'hook-timing',
    group: 'sessions',
    title: 'Hook timing log',
    summary: 'Log how long each hook process runs, to find the slow hooks.',
    switch: { kind: 'env', env: 'OMC_HOOK_TIMING', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'A timing row for each hook process is appended to the JEV log folder.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'obs-remote',
    group: 'sessions',
    title: 'Forward observations to a relay',
    summary: 'Send captured session observations to a relay URL, with the secret read from a variable.',
    switch: { kind: 'env', env: 'OMC_OBS_REMOTE', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'sends-data',
        when: 'on',
        text: 'Captured observations are sent to the relay URL in OMC_OBS_REMOTE_URL.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'Each observation is queued as a file in the OMC notification outbox until it is delivered.',
      },
      {
        kind: 'runs-program',
        when: 'on',
        text: 'A background child process sends the queued observations to the relay.',
      },
    ],
    surface: 'session',
    needs: [
      { kind: 'env', anyOf: ['OMC_OBSERVATIONS'] },
      { kind: 'env', anyOf: ['OMC_OBS_REMOTE_URL'] },
      { kind: 'env', anyOf: ['OMC_OBS_REMOTE_SECRET_ENV'] },
    ],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'onboarding',
    group: 'sessions',
    title: 'Setup checklist at session start',
    summary: 'Show the open setup items at session start until every item is marked.',
    switch: { kind: 'env', env: 'OMC_ONBOARDING', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'writes-files',
        when: 'on',
        text: 'A checklist file is written in the OMC config folder.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'hook-integrity',
    group: 'safety',
    title: 'Hook integrity check',
    summary: 'Warn about, or refuse, a hook file that differs from its saved baseline.',
    switch: {
      kind: 'env',
      env: 'OMC_HOOK_INTEGRITY',
      on: 'enforce',
      off: 'off',
      modes: [
        { value: 'warn', label: 'Warn about a changed hook' },
        { value: 'enforce', label: 'Refuse the hook' },
      ],
    },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'blocks',
        when: 'on',
        mode: 'enforce',
        text: 'A hook that differs from its baseline is refused or skipped.',
      },
      {
        kind: 'blocks',
        when: 'on',
        text: 'In warn and enforce alike, writes into the baseline folder or its parent folders are refused.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'A baseline of hook file hashes is written to OMC_STATE_DIR, else ~/.omc, when none exists or the plugin version changed.',
      },
      {
        kind: 'removes-protection',
        when: 'off',
        text: 'Hook files may change without a check against their baseline.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md',
  },
  {
    id: 'sdk-ast-tools',
    group: 'sessions',
    title: 'Pre-approve AST tools in SDK sessions',
    summary: 'Pre-approve ast-grep tools in createOmcSession; off only stops pre-approval. Claude Code does not read it.',
    switch: { kind: 'config', file: 'omc-jsonc', path: 'features.astTools', on: true, off: false },
    whenUnset: { state: 'on' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/GETTING-STARTED.md',
  },
  {
    id: 'sdk-project-context',
    group: 'sessions',
    title: 'Project files in SDK sessions',
    summary: 'Add project context files to the system prompt of SDK sessions (createOmcSession) only.',
    switch: { kind: 'config', file: 'omc-jsonc', path: 'features.autoContextInjection', on: true, off: false },
    whenUnset: { state: 'on' },
    effects: [
      {
        kind: 'less-context',
        when: 'off',
        text: 'Sessions started by the SDK no longer get the project context files in their system prompt.',
      },
    ],
    surface: 'session',
    needs: [],
    docs: 'docs/REFERENCE.md',
  },
];

const settings: SettingEntry[] = [
  { kind: 'value', name: 'OMC_AUTO_CHECKPOINT_KEEP', feature: 'auto-checkpoint' },
  { kind: 'value', name: 'OMC_AUTO_CHECKPOINT_DAYS', feature: 'auto-checkpoint' },
  { kind: 'value', name: 'OMC_CRASH_REPO', feature: 'crash-log' },
  { kind: 'value', name: 'OMC_CRASH_SENTRY_DSN', feature: 'crash-log' },
  { kind: 'value', name: 'OMC_OBS_REMOTE_SECRET_ENV', feature: 'obs-remote' },
  { kind: 'value', name: 'OMC_OBS_REMOTE_URL', feature: 'obs-remote' },
  { kind: 'value', name: 'omc-jsonc:externalModels.defaults.antigravityModel', feature: 'external-models' },
  { kind: 'value', name: 'omc-jsonc:externalModels.defaults.codexModel', feature: 'external-models' },
  { kind: 'value', name: 'omc-jsonc:externalModels.defaults.cursorModel', feature: 'external-models' },
  { kind: 'value', name: 'omc-jsonc:externalModels.defaults.geminiModel', feature: 'external-models' },
  { kind: 'value', name: 'omc-jsonc:externalModels.defaults.grokModel', feature: 'external-models' },
  { kind: 'value', name: 'omc-jsonc:externalModels.defaults.opencodeModel', feature: 'external-models' },
  { kind: 'value', name: 'omc-jsonc:externalModels.defaults.provider', feature: 'external-models' },
  { kind: 'value', name: 'OMC_EXTERNAL_MODELS_FALLBACK_POLICY', feature: 'external-models' },
];

const internal: GroupFile['internal'] = [
  {
    name: 'OMC_HOOK_CONFIG',
    reason: 'Path of the hook notification config file that scripts/persistent-mode.mjs:767 reads instead of the default in the Claude config directory; src/notifications/hook-config.ts:29 says it exists for tests, so users leave it unset.',
  },
  {
    name: 'OMC_WHATSAPP_CLOUD_API_VERSION',
    reason: 'Graph API version in the request URL of WhatsApp Cloud (default v20.0), read by src/notifications/platforms/whatsapp-cloud.ts:66; the panel has no WhatsApp Cloud feature to show it under, so it stays a variable set by hand.',
  },
  {
    name: 'OMC_WHATSAPP_CLOUD_APP_SECRET',
    reason: 'Meta app secret that src/notifications/platforms/whatsapp-cloud.ts:62 uses to check the signature of incoming webhook posts and to start the listener; the panel has no WhatsApp Cloud feature to show it under, so it is a credential set by hand.',
  },
  {
    name: 'OMC_WHATSAPP_CLOUD_HOME_CHANNEL',
    reason: 'Recipient number, digits only, that src/notifications/platforms/whatsapp-cloud.ts:65 uses as the default target of notifications; the panel has no WhatsApp Cloud feature to show it under, so it stays a variable set by hand.',
  },
  {
    name: 'OMC_HOOK_BACKGROUND_CHILD',
    reason: 'Set by OMC on the background child processes it starts; the user never sets it.',
  },
  {
    name: 'OMC_HOOK_BRIDGE',
    reason: 'Only copied into the environment of the session-end child processes; no code reads it as a setting.',
  },
  {
    name: 'OMC_RECOVER_BOOT_TIME',
    reason: 'Replaces the boot time of the recovery scan; docs/RECOVER.md says it exists for tests.',
  },
  {
    name: 'OMC_HOOK_SHADOW',
    reason: 'The comparison records stay in the memory of the hook process; only the tests call readShadowLog and summarizeShadowLog.',
  },
  {
    name: 'omc-jsonc:externalModels.fallbackPolicy.allowCrossProvider',
    reason: 'Only the loader default reads it; no runtime code reads the fallback policy, so the value changes nothing.',
  },
  {
    name: 'omc-jsonc:externalModels.fallbackPolicy.crossProviderOrder',
    reason: 'Only the loader default reads it; no runtime code reads the fallback order, so the value changes nothing.',
  },
  {
    name: 'omc-jsonc:externalModels.fallbackPolicy.onModelFailure',
    reason: 'Only the loader reads it; no runtime code reads the failure policy, so the value changes nothing.',
  },
  {
    name: 'omc-jsonc:externalModels.rolePreferences',
    reason: retiredReason('externalModels.rolePreferences'),
  },
  {
    name: 'omc-jsonc:externalModels.taskPreferences',
    reason: retiredReason('externalModels.taskPreferences'),
  },
];

const group: GroupFile = { features, settings, internal };

export default group;
