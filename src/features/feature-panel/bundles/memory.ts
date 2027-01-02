import type { BundleEntry, StandaloneEntry } from '../types.js';

export const bundles: readonly BundleEntry[] = [
  {
    id: 'project-memory',
    title: 'Project memory',
    summary: 'Save decisions and notes for this project, so Claude can find them in later sessions.',
    group: 'memory',
    starter: 6,
    core: [
      {
        feature: 'memory',
        onBecause: 'Your notes go to another service only if you set up a search or memory service yourself.',
      },
    ],
    choices: [],
    addons: [
      {
        feature: 'memory-recall',
        mode: 'on',
        without: 'Claude is not reminded of saved notes when you ask about the past.',
        onBecause: 'Text goes to an outside service only if you set one up for searching or choosing notes.',
      },
      {
        feature: 'memory-index',
        without: 'Wiki pages that match but are not approved for recall are not mentioned to Claude.',
        onBecause: 'Notes leave this computer only if you set the address of a search service.',
      },
      {
        feature: 'memory-capture',
        without: 'Lines such as \'remember this\' are not collected for your review.',
      },
      {
        feature: 'memory-utility',
        without: 'You cannot mark a note as harmful or outdated, so it can keep coming back.',
      },
      {
        feature: 'memory-guard',
        without: 'New notes are saved without a check for banned text and contradictions.',
        onBecause: 'It refuses only text you banned. It marks contradicting notes, and asks you only in Claude Code\'s own memory.',
      },
      {
        feature: 'recall-search',
        without: 'Claude cannot search notes, saved output and past sessions with one tool.',
      },
      {
        feature: 'memory-history',
        without: 'Changes to the memory Claude Code saves for a project are not recorded, so you cannot undo them.',
      },
      {
        feature: 'off-record',
        without: 'You cannot mark a session with omc: off-record, so OMC sends nothing from it and its memory learns nothing.',
        onBecause: 'It acts only in a session you mark with omc: off-record.',
      },
      {
        feature: 'project-memory-frame',
        without: 'Notes shown at session start carry no remark that they may be out of date.',
      },
      {
        feature: 'top-of-mind-directives',
        without: 'Your most important project rules are not repeated with each message.',
      },
      {
        feature: 'tools-memory-directives',
        without: 'Claude cannot delete an outdated project rule for you.',
      },
      {
        feature: 'auto-memory',
        without: 'OMC writes no summary of your past sessions.',
        startsOff: 'It uses your Claude plan, up to nine calls a day per project, and covers every project.',
      },
    ],
    uses: [],
    skills: [
      'memory-review',
      'remember',
      'recall',
    ],
  },
  {
    id: 'memory-copies',
    title: 'Back up and share memory',
    summary: 'Keep copies of your project notes, sync them between computers, or send them to other apps.',
    group: 'memory',
    core: [],
    choices: [
      {
        id: 'copy-kind',
        title: 'What to keep or share',
        pick: 'any',
        of: [
          {
            feature: 'memory-backup',
          },
          {
            feature: 'memory-sync-git',
            startsOff: 'It sends your notes to a git repository, and git history keeps them.',
          },
          {
            feature: 'memory-publish',
            startsOff: 'New pages go to the app you set as plain text.',
          },
          {
            feature: 'memory-palace',
          },
          {
            feature: 'project-move',
          },
        ],
      },
    ],
    addons: [],
    uses: [],
    skills: [
      'memory-palace',
    ],
  },
  {
    id: 'wiki-upkeep',
    title: 'Keep the wiki reliable',
    summary: 'Keep old versions, evidence and links of the project wiki pages, and check them in one report.',
    group: 'memory',
    core: [],
    choices: [
      {
        id: 'wiki-records',
        title: 'What the wiki keeps',
        pick: 'all',
        of: [
          {
            feature: 'wiki-history',
            without: 'You cannot read an earlier version of a wiki page.',
          },
          {
            feature: 'wiki-claims',
            without: 'Statements in the wiki are not stored with their evidence.',
          },
          {
            feature: 'wiki-graph',
            without: 'Claude cannot save or follow named links between pages.',
          },
        ],
      },
    ],
    addons: [],
    uses: [],
    skills: [
      'wiki',
    ],
  },
  {
    id: 'document-work',
    title: 'Help with document work',
    summary: 'Notice research and writing tasks, and tell Claude how to work on them and when they are finished.',
    group: 'memory',
    core: [
      {
        feature: 'knowledge-mode',
      },
    ],
    choices: [],
    addons: [
      {
        feature: 'knowledge-gates',
        without: 'Claude is not told what counts as finished when a work mode starts on a document.',
      },
    ],
    uses: [],
    skills: [
      'km',
    ],
  },
];

export const standalone: readonly StandaloneEntry[] = [
  {
    feature: 'references',
    kind: 'SINGLE_TOOL',
    reason: 'Lets Claude read other repositories under short names; needs git and a list you make.',
  },
  {
    feature: 'project-registers',
    kind: 'GENERAL_RULE',
    reason: 'Shows the latest design and open issue counts at session start; needs the lists of two skills.',
  },
  {
    feature: 'message-ref',
    kind: 'GENERAL_RULE',
    reason: 'Lets you point at an earlier answer by its id; needs no setup beyond the switch and the OMC plugin.',
  },
  {
    feature: 'tools-hindsight',
    kind: 'OWN_SERVICE',
    reason: 'Needs a Hindsight memory server of your own; it does not use OMC\'s notes.',
  },
  {
    feature: 'only-tools',
    kind: 'OFF_SWITCH',
    reason: 'Meant for another AI app, not for Claude Code; you set it in the MCP settings of that app.',
  },
  {
    feature: 'memory-project',
    kind: 'OWN_SERVICE',
    reason: 'Meant for another AI app that uses OMC memory; you type the project folder in its MCP settings.',
  },
];
