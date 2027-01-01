/**
 * Sessions and diagnostics: checkpoints, recovery, transcripts, journals, hook timing and the settings of the hooks.
 */

import type { FeatureEntry, GroupFile, SettingEntry } from '../types.js';
import { retiredReason } from '../retired-reason.js';

const features: FeatureEntry[] = [
  {
    id: 'native-first',
    group: 'sessions',
    title: 'Prefer Claude Code\'s own commands',
    summary: 'Remind Claude to use /init, /code-review or /security-review for plain requests.',
    switch: { kind: 'env', env: 'OMC_NATIVE_FIRST', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [],
    surface: 'session',
    needs: [],
    docs: 'docs/HOOKS.md#sessionstart',
  },
  {
    id: 'auto-checkpoint',
    group: 'sessions',
    title: 'Automatic restore points',
    summary: 'Once per turn, before Claude first changes files, save a state you can go back to.',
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
        text: 'No restore point is saved before a turn, and preserve-dirty copies work only before destructive git commands.',
      },
    ],
    surface: 'both',
    needs: [{ kind: 'program', anyOf: ['git'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'checkpoint-warmup',
    group: 'sessions',
    title: 'Finish restore points in background',
    summary: 'When a restore point runs past 8 seconds, index its files in the background for the next turn.',
    switch: { kind: 'env', env: 'OMC_CHECKPOINT_WARMUP', on: '1', off: '0' },
    whenUnset: { state: 'off' },
    effects: [
      {
        kind: 'runs-program',
        when: 'on',
        text: 'A turn whose snapshot runs past 8 seconds starts a background process that indexes the files for up to 5 minutes.',
      },
      {
        kind: 'writes-files',
        when: 'on',
        text: 'The background process writes its file index into the git directory, and a small attempt record beside it.',
      },
    ],
    surface: 'session',
    needs: [{ kind: 'feature', anyOf: ['auto-checkpoint'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'recover',
    group: 'sessions',
    title: 'Reopen long runs after a restart',
    summary: 'Plugin only: remember long OMC runs so that omc recover can resume them; resumed ones cost tokens.',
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
    title: 'Keep copies of old sessions',
    summary: 'Copy session transcripts to the OMC archive about a week before Claude Code deletes them.',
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
    title: 'Attach an earlier session with @',
    summary: 'List the recent sessions of this project after @, so that you can attach one to a message.',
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
    title: 'Log of sent notifications',
    summary: 'Keep a local list of delivered notices, without their text. Read it with omc ledger query.',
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
    needs: [{ kind: 'feature', anyOf: ['notify'] }],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'crash-log',
    group: 'sessions',
    title: 'Log of OMC failures',
    summary: 'Write down when OMC\'s own scripts, tool server or commands crash, so that you can see why.',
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
    title: 'Kind of error in the trace',
    summary: 'Add the kind of error, such as timeout or missing file, and a short extract to the session timeline.',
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
    title: 'How long OMC scripts take',
    summary: 'Write down the running time of each OMC script, to find the one that slows Claude down.',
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
    title: 'Send observations to your server',
    summary: 'Send a copy of each recorded tool call to a web address that you set.',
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
      { kind: 'env', anyOf: ['OMC_OBSERVATIONS'], values: { OMC_OBSERVATIONS: '1' } },
      { kind: 'env', anyOf: ['OMC_OBS_REMOTE_URL'] },
      { kind: 'env', anyOf: ['OMC_OBS_REMOTE_SECRET_ENV'] },
    ],
    docs: 'docs/REFERENCE.md',
  },
  {
    id: 'onboarding',
    group: 'sessions',
    title: 'Guided tour of OMC',
    summary: 'At session start, give Claude a list of ten OMC features to try with you, until all are done.',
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
    title: 'Check OMC\'s hook files for changes',
    summary: 'Compare OMC\'s hook files with saved fingerprints, and warn about or block a changed one.',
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
    title: 'Pre-approve ast-grep in SDK sessions',
    summary: 'Let SDK sessions search and replace code by its structure without asking. Claude Code ignores this switch.',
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
    summary: 'Add AGENTS.md and CLAUDE.md to the instructions of SDK sessions. Claude Code ignores this switch.',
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
];

const internal: GroupFile['internal'] = [
  {
    name: 'OMC_HOOK_CONFIG',
    reason: 'Path of the hook notification config file that scripts/persistent-mode.mjs:767 and src/notifications/hook-config.ts:34 read instead of the default in the Claude config directory; hook-config.ts:29 says it is overridable for testing.',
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
    reason: 'Each shadow comparison record is appended to state/hook-shadow.jsonl under the OMC state root (src/hooks/registry/shadow.ts:228-230); no command reads that file.',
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
    name: 'OMC_EXTERNAL_MODELS_FALLBACK_POLICY',
    reason: 'The loader writes it into externalModels.fallbackPolicy.onModelFailure (src/config/loader.ts); no runtime code acts on the policy, so the value changes nothing.',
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
