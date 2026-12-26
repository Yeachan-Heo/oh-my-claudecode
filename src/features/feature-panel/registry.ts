/**
 * The OMC features that `omc features list|enable|disable` shows and switches. Each group file lists the features and settings
 * of one group; `buildRegistry` joins them and refuses a clash between two entries. The entries below stand in for the group
 * files until those are added.
 */

import type { FeatureEntry, GroupFile, Registry, SettingEntry, Switch } from './types.js';

/** The variable that a switch reads, or undefined when the switch names none. */
export function variableOf(sw: Switch): string | undefined {
  switch (sw.kind) {
    case 'env':
    case 'list':
    case 'config':
    case 'manual':
      return sw.env;
    case 'command':
      return sw.env?.env;
  }
}

/** The name two switches must not share. A list item shares its variable with the other items, so it is named with its item. */
function claimKey(sw: Switch): string | undefined {
  const name = variableOf(sw);
  if (name === undefined) return undefined;
  return sw.kind === 'list' ? `${name}:${sw.item}` : name;
}

/**
 * Joins the group files into one registry. Throws when two features share an id, or when two switches (or a setting's name)
 * share a variable, and names both owners.
 */
export function buildRegistry(files: readonly GroupFile[]): Registry {
  const features: FeatureEntry[] = [];
  const settings: SettingEntry[] = [];
  const internal: Registry['internal'] = [];
  const featureIds = new Set<string>();
  const claimed = new Map<string, string>();
  const claim = (key: string, owner: string): void => {
    const first = claimed.get(key);
    if (first !== undefined) throw new Error(`duplicate variable ${key}: ${first} and ${owner} both use it`);
    claimed.set(key, owner);
  };

  for (const file of files) {
    for (const feature of file.features) {
      if (featureIds.has(feature.id)) throw new Error(`duplicate feature id: ${feature.id}`);
      featureIds.add(feature.id);
      const key = claimKey(feature.switch);
      if (key !== undefined) claim(key, `feature ${feature.id}`);
      features.push(feature);
    }
    for (const setting of file.settings) {
      if (setting.kind === 'option') {
        const key = claimKey(setting.switch);
        if (key !== undefined) claim(key, `setting ${setting.name}`);
      } else {
        claim(setting.name, `setting ${setting.name}`);
      }
      settings.push(setting);
    }
    internal.push(...file.internal);
  }
  return { features, settings, internal };
}

const ENTRY_FILES: readonly GroupFile[] = [
  {
    features: [
      {
        id: 'auto-check',
        group: 'code',
        title: 'Lint after edits, tests at stop',
        summary: 'Run the lint of an edited file after each edit and send failures back to the agent.',
        switch: { kind: 'env', env: 'OMC_AUTO_CHECK', on: '1', off: '0' },
        whenUnset: { state: 'depends', note: 'Runs only in repositories with an autoCheck entry.' },
        reader: 'AUTO_CHECK',
        effects: [
          {
            kind: 'blocks',
            when: 'on',
            text: 'A failing test at the end of a turn blocks the stop for a few fix rounds.',
          },
        ],
        surface: 'session',
        needs: [{ kind: 'config', file: 'omc-config', path: 'autoCheck.repos' }],
        docs: 'docs/HOOKS.md#auto-check-auto-checkmjs',
      },
      {
        id: 'auto-checkpoint',
        group: 'sessions',
        title: 'Automatic checkpoints',
        summary: 'Record a checkpoint of the working tree when each turn starts.',
        switch: { kind: 'env', env: 'OMC_AUTO_CHECKPOINT', on: '1', off: '0' },
        whenUnset: { state: 'depends', note: 'On in a git repository, off outside one.' },
        reader: 'AUTO_CHECKPOINT',
        effects: [
          {
            kind: 'git-or-github',
            when: 'on',
            text: 'Checkpoints add refs under refs/omc, and git push --mirror also pushes them.',
          },
          {
            kind: 'writes-files',
            when: 'on',
            text: 'Outside git, checkpoints go to a shadow directory in the OMC state directory.',
          },
        ],
        surface: 'both',
        needs: [{ kind: 'program', anyOf: ['git'] }],
        docs: 'docs/REFERENCE.md#automatic-checkpoints-omc_auto_checkpoint-on-in-a-git-repository-by-default',
      },
      {
        id: 'redact-tool-output',
        group: 'safety',
        title: 'Mask credentials in tool output',
        summary: 'Mask credentials in tool output before the model reads it.',
        switch: { kind: 'env', env: 'OMC_REDACT_TOOL_OUTPUT', on: '1', off: '0' },
        whenUnset: { state: 'off' },
        effects: [
          {
            kind: 'removes-protection',
            when: 'off',
            text: 'Credential values in tool output reach the model unmasked.',
          },
        ],
        surface: 'session',
        hooks: ['post-tool-use'],
        needs: [],
        docs: 'docs/TOOLS.md#secrets-opt-in-group-secrets',
      },
      {
        id: 'recover',
        group: 'sessions',
        title: 'Session recovery records',
        summary: 'Record the sessions an interruption stops, for `omc recover`.',
        switch: { kind: 'env', env: 'OMC_RECOVER', on: '1', off: '0' },
        whenUnset: { state: 'off' },
        effects: [
          {
            kind: 'writes-files',
            when: 'on',
            text: 'Writes a record of each session under the OMC state directory.',
          },
        ],
        surface: 'both',
        needs: [],
        docs: 'docs/RECOVER.md',
      },
      {
        id: 'reply-enabled',
        group: 'messages',
        title: 'Reply to notifications',
        summary: 'Reply to notifications from Telegram (needs the bot token).',
        switch: { kind: 'env', env: 'OMC_REPLY_ENABLED', on: 'true', off: 'false' },
        whenUnset: { state: 'depends', note: 'Off unless notifications.reply.enabled is true in the config file.' },
        reader: 'REPLY_ENABLED',
        effects: [
          {
            kind: 'sends-data',
            when: 'on',
            text: 'Confirmations of injected replies are posted to the Telegram chat.',
          },
        ],
        surface: 'session',
        needs: [
          { kind: 'check', name: 'telegram-token' },
          { kind: 'config', file: 'omc-config', path: 'notifications.enabled' },
        ],
        docs: 'docs/NOTIFICATIONS.md#replies',
        whatsNew: { since: '5.13.0', decision: 'required', requires: 'telegram-token' },
      },
    ],
    settings: [],
    internal: [],
  },
];

export const FEATURE_REGISTRY: readonly FeatureEntry[] = Object.freeze(buildRegistry(ENTRY_FILES).features);
