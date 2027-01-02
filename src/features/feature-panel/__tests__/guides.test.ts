import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { catalog } from '../catalog.js';
import { REGISTRY, variableOf } from '../registry.js';
import { leafNeeds, type BundleGuide, type BundleMember, type FeatureGuide, type OptionalTexts, type SettingEntry } from '../types.js';
import { readInputs } from './coverage-scan.js';
import { senderAllowed } from '../../../notifications/platforms/inbound.js';
import { platformAdapters, platformSwitchName } from '../../../notifications/platforms/registry.js';

// The texts of the panel's guides (guides/*.ts) and of the entries they describe. Nothing here reads a file outside the repo.
const GUIDES = new URL('../guides/', import.meta.url);
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/** A name the code reads by a literal: `process.env.NAME`, `env.NAME`, `'NAME'` or `"NAME"`. A backtick mention in a comment does not count. */
const LITERAL_READ = /(?:\.|['"])(OMC_[A-Z0-9_]+)\b/g;

/** A pairing file that does not exist, so the gate reads only the environment. */
const NO_PAIRING_FILE = '/nonexistent/omc-guides-test/allow.json';

/**
 * The sender list of each chat adapter that has an inbound listener: `<platformSwitchName(id)>_ALLOWED_USERS`, built in
 * src/notifications/platforms/inbound.ts (senderAllowed). The name maps to the adapter id that the gate is called with.
 */
function gateNames(): Map<string, string> {
  return new Map(
    platformAdapters()
      .filter((adapter) => adapter.startInbound !== undefined)
      .map((adapter) => [`${platformSwitchName(adapter.id)}_ALLOWED_USERS`, adapter.id]),
  );
}

const features = REGISTRY.features;
const featureById = new Map(features.map((feature) => [feature.id, feature]));
const options = REGISTRY.settings.filter((setting): setting is Extract<SettingEntry, { kind: 'option' }> => setting.kind === 'option');
const optionByName = new Map(options.map((option) => [option.name, option]));
const bundleById = new Map(catalog.bundles.map((bundle) => [bundle.id, bundle]));
const guides = catalog.guides;

const FORBIDDEN = ['It is useful', 'Allows you to', 'This feature', 'when you need'];

/** A text of a guide or an entry, with the place it is in, for the failure messages. */
interface Text {
  where: string;
  text: string;
}

const featureGuideTexts = (id: string, guide: FeatureGuide): Text[] => [
  { where: `feature ${id} does`, text: guide.does },
  { where: `feature ${id} when`, text: guide.when },
  ...(guide.example === undefined ? [] : [{ where: `feature ${id} example`, text: guide.example }]),
  { where: `feature ${id} after`, text: guide.after },
  ...guide.with.map((link) => ({ where: `feature ${id} with ${link.feature}`, text: link.why })),
];

const bundleGuideTexts = (id: string, guide: BundleGuide): Text[] => [
  { where: `bundle ${id} does`, text: guide.does },
  { where: `bundle ${id} when`, text: guide.when },
  { where: `bundle ${id} after`, text: guide.after },
  { where: `bundle ${id} youNeed`, text: guide.youNeed },
];

/** Every text a user reads from the guides, the entries and the bundles. */
function allTexts(): Text[] {
  const texts: Text[] = [];
  for (const [id, guide] of Object.entries(guides.features)) texts.push(...featureGuideTexts(id, guide));
  for (const [id, guide] of Object.entries(guides.bundles)) texts.push(...bundleGuideTexts(id, guide));
  for (const [name, text] of Object.entries(guides.options)) texts.push({ where: `option ${name} guide`, text });
  for (const feature of features) {
    texts.push({ where: `feature ${feature.id} title`, text: feature.title }, { where: `feature ${feature.id} summary`, text: feature.summary });
  }
  for (const option of options) {
    texts.push({ where: `option ${option.name} title`, text: option.title }, { where: `option ${option.name} summary`, text: option.summary });
  }
  for (const bundle of catalog.bundles) {
    texts.push({ where: `bundle ${bundle.id} title`, text: bundle.title }, { where: `bundle ${bundle.id} summary`, text: bundle.summary });
    for (const choice of bundle.choices) {
      texts.push({ where: `bundle ${bundle.id} choice ${choice.id}`, text: choice.title });
      for (const member of choice.of) texts.push(...memberTexts(bundle.id, member));
    }
    for (const member of bundle.core) texts.push(...memberTexts(bundle.id, member));
    for (const addon of bundle.addons) texts.push(...memberTexts(bundle.id, addon));
  }
  for (const standalone of catalog.standalone) texts.push({ where: `standalone ${standalone.feature}`, text: standalone.reason });
  for (const conflict of catalog.conflicts) texts.push({ where: `conflict ${conflict.a}|${conflict.b}`, text: conflict.text });
  return texts;
}

function memberTexts(bundleId: string, member: { feature: string; without?: string; startsOff?: string; onBecause?: string }): Text[] {
  return (['without', 'startsOff', 'onBecause'] as const).flatMap((field) => {
    const text = member[field];
    return text === undefined ? [] : [{ where: `bundle ${bundleId} ${member.feature} ${field}`, text }];
  });
}

/** The fields that must differ between items: does, when, after and without. Each item is named by its place. */
function fieldValues(): Record<'does' | 'when' | 'after' | 'without', Text[]> {
  const out = { does: [] as Text[], when: [] as Text[], after: [] as Text[], without: [] as Text[] };
  for (const [id, guide] of Object.entries(guides.features)) {
    out.does.push({ where: `feature ${id}`, text: guide.does });
    out.when.push({ where: `feature ${id}`, text: guide.when });
    out.after.push({ where: `feature ${id}`, text: guide.after });
  }
  for (const [id, guide] of Object.entries(guides.bundles)) {
    out.does.push({ where: `bundle ${id}`, text: guide.does });
    out.when.push({ where: `bundle ${id}`, text: guide.when });
    out.after.push({ where: `bundle ${id}`, text: guide.after });
  }
  for (const bundle of catalog.bundles) {
    const members: (BundleMember & OptionalTexts)[] = [...bundle.core, ...bundle.choices.flatMap((choice) => choice.of), ...bundle.addons];
    for (const member of members) {
      if (member.without !== undefined) out.without.push({ where: `bundle ${bundle.id} ${member.feature}`, text: member.without });
    }
  }
  return out;
}

/** The first four words of a text, lower-cased, without punctuation. */
function openingOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .slice(0, 4)
    .join(' ');
}

describe('guides: every entry has its text', () => {
  it('has a feature guide for every feature and for no unknown id', () => {
    expect(features.map((feature) => feature.id).filter((id) => !Object.hasOwn(guides.features, id))).toEqual([]);
    expect(Object.keys(guides.features).filter((id) => !featureById.has(id))).toEqual([]);
  });

  it('has a bundle guide for every bundle and for no unknown id', () => {
    expect(catalog.bundles.map((bundle) => bundle.id).filter((id) => !Object.hasOwn(guides.bundles, id))).toEqual([]);
    expect(Object.keys(guides.bundles).filter((id) => !bundleById.has(id))).toEqual([]);
  });

  it('has an option guide for every option and for no unknown name', () => {
    expect(options.map((option) => option.name).filter((name) => !Object.hasOwn(guides.options, name))).toEqual([]);
    expect(Object.keys(guides.options).filter((name) => !optionByName.has(name))).toEqual([]);
  });
});

describe('guides: length limits', () => {
  it('keeps the feature and bundle guides within their limits', () => {
    const bad: string[] = [];
    for (const [id, guide] of Object.entries(guides.features)) {
      if (guide.does.length > 280) bad.push(`feature ${id} does`);
      if (guide.when.length > 200) bad.push(`feature ${id} when`);
      if (guide.example !== undefined && guide.example.length > 200) bad.push(`feature ${id} example`);
      if (guide.after.length > 320) bad.push(`feature ${id} after`);
      if (guide.with.length > 3) bad.push(`feature ${id} with: more than three`);
      for (const link of guide.with) if (link.why.length > 90) bad.push(`feature ${id} with ${link.feature} why`);
    }
    for (const [id, guide] of Object.entries(guides.bundles)) {
      if (guide.does.length > 280) bad.push(`bundle ${id} does`);
      if (guide.when.length > 200) bad.push(`bundle ${id} when`);
      if (guide.after.length > 320) bad.push(`bundle ${id} after`);
      if (guide.youNeed.length > 200 && guide.youNeed !== 'Nothing else.') bad.push(`bundle ${id} youNeed`);
    }
    expect(bad).toEqual([]);
  });

  it('keeps the option guides within 240 characters', () => {
    expect(Object.entries(guides.options).filter(([, text]) => text.length > 240).map(([name]) => name)).toEqual([]);
  });

  it('keeps the entry titles within 40 characters and the summaries within 110', () => {
    const bad = [
      ...features.filter((feature) => feature.title.length > 40).map((feature) => `feature ${feature.id} title`),
      ...features.filter((feature) => feature.summary.length > 110).map((feature) => `feature ${feature.id} summary`),
      ...catalog.bundles.filter((bundle) => bundle.title.length > 40).map((bundle) => `bundle ${bundle.id} title`),
      ...catalog.bundles.filter((bundle) => bundle.summary.length > 110).map((bundle) => `bundle ${bundle.id} summary`),
    ];
    expect(bad).toEqual([]);
  });

  it('keeps each with link to a feature of the registry', () => {
    const bad = Object.entries(guides.features).flatMap(([id, guide]) =>
      guide.with.filter((link) => !featureById.has(link.feature)).map((link) => `feature ${id} with ${link.feature}`),
    );
    expect(bad).toEqual([]);
  });
});

describe('guides: the texts say something of their own', () => {
  it('gives every feature and bundle a does that differs from its summary and does not start with its title', () => {
    const bad: string[] = [];
    for (const [id, guide] of Object.entries(guides.features)) {
      const feature = featureById.get(id);
      if (feature === undefined) continue;
      if (guide.does === feature.summary) bad.push(`feature ${id}: does equals summary`);
      if (guide.does.startsWith(feature.title)) bad.push(`feature ${id}: does starts with title`);
    }
    for (const [id, guide] of Object.entries(guides.bundles)) {
      const bundle = bundleById.get(id);
      if (bundle === undefined) continue;
      if (guide.does === bundle.summary) bad.push(`bundle ${id}: does equals summary`);
      if (guide.does.startsWith(bundle.title)) bad.push(`bundle ${id}: does starts with title`);
    }
    expect(bad).toEqual([]);
  });

  it('keeps every does, when, after and without different from the others of its field', () => {
    const bad: string[] = [];
    for (const [field, items] of Object.entries(fieldValues())) {
      const seen = new Map<string, string>();
      for (const item of items) {
        const first = seen.get(item.text);
        if (first !== undefined) bad.push(`${field}: ${item.where} equals ${first}`);
        else seen.set(item.text, item.where);
      }
    }
    expect(bad).toEqual([]);
  });

  it('lets no more than five texts of one field open with the same four words', () => {
    const bad: string[] = [];
    for (const [field, items] of Object.entries(fieldValues())) {
      const count = new Map<string, number>();
      for (const item of items) count.set(openingOf(item.text), (count.get(openingOf(item.text)) ?? 0) + 1);
      for (const [opening, n] of count) if (n > 5) bad.push(`${field}: ${n} texts open with "${opening}"`);
    }
    expect(bad).toEqual([]);
  });

  it('uses none of the forbidden phrases, in any letter case', () => {
    const bad = allTexts().flatMap(({ where, text }) =>
      FORBIDDEN.filter((phrase) => text.toLowerCase().includes(phrase.toLowerCase())).map((phrase) => `${where}: "${phrase}"`),
    );
    expect(bad).toEqual([]);
  });
});

describe('guides: the team and browser wording', () => {
  it('says that a team led live elsewhere is left out, and what the browser effects reply lists', () => {
    expect(guides.features['team-mail-reminders']?.after).toContain('A team led live elsewhere is left out');
    expect(optionByName.get('OMC_BROWSER_EFFECTS')?.summary).toBe("Replies to actions on the session's pages can list navigation, new pages, downloads, errors. Native Chrome.");
  });
});

describe('guides: first use of memory', () => {
  const recall = guides.features['memory-recall'];

  it('names the remember request and the approval command in the after text', () => {
    expect(recall?.after).toContain('omc: remember');
    expect(recall?.after).toContain('omc memory approve <id>');
  });

  it('says that notes and claims come back with OMC_MEMORY=1, not only without it, and names no rules', () => {
    const does = recall?.does ?? '';
    expect(does).toMatch(/with OMC_MEMORY=1[^.]*\bnotes\b/i);
    expect(does).not.toMatch(/without OMC_MEMORY=1[^.]*\bnotes\b/i);
    expect(does).not.toMatch(/\brules?\b/i);
  });
});

describe('guides: the memory sets', () => {
  it('names the change record in the project memory guide, and not in the copies guide', () => {
    const copies = guides.bundles['memory-copies'];
    const copiesText = [copies?.does, copies?.after, copies?.youNeed].join(' ');
    expect(copiesText).not.toMatch(/change record|record of changes/i);
    expect(guides.bundles['project-memory']?.after).toContain('the change record');
  });
});

describe('guides: the protection set and off-record', () => {
  const protection = guides.bundles['private-data'];

  it('does not name off-record in what the protection set does', () => {
    expect(protection?.does ?? '').not.toMatch(/off[- ](the )?record/i);
  });

  it('points from the protection set to the project memory set for off-record', () => {
    expect(protection?.after ?? '').toMatch(/off-record[^.]*Project memory set/);
  });
});

describe('guides: names and imports', () => {
  it('names only OMC_ variables that the registry or the code reads', async () => {
    const inputs = await readInputs(REPO_ROOT);
    const literal = inputs.production.flatMap((file) => [...file.text.matchAll(LITERAL_READ)].map((match) => match[1] ?? ''));
    const known = new Set<string>([
      ...REGISTRY.settings.map((setting) => setting.name),
      ...features.flatMap((feature) => {
        const name = variableOf(feature.switch);
        const needed = feature.needs.flatMap(leafNeeds).flatMap((need) => (need.kind === 'env' ? need.anyOf : []));
        return name === undefined ? needed : [name, ...needed];
      }),
      ...REGISTRY.internal.map((internal) => internal.name),
      ...literal,
      ...gateNames().keys(),
    ]);
    const bad = allTexts().flatMap(({ where, text }) =>
      [...text.matchAll(/\bOMC_[A-Z0-9_]+\b/g)].map((match) => match[0]).filter((name) => !known.has(name)).map((name) => `${where}: ${name}`),
    );
    expect(bad).toEqual([]);
  });

  it('reads the sender list of every chat adapter with an inbound listener in the sender gate', () => {
    const bad = [...gateNames()].flatMap(([name, id]) => [
      ...(senderAllowed(id, 'probe-sender', { [name]: 'probe-sender' }, NO_PAIRING_FILE) ? [] : [`${name}: not read for ${id}`]),
      ...(senderAllowed(id, 'probe-sender', {}, NO_PAIRING_FILE) ? [`${name}: admits a sender without the list`] : []),
    ]);
    expect(bad).toEqual([]);
  });

  it('imports every guide file in index.ts', () => {
    const index = readFileSync(new URL('index.ts', GUIDES), 'utf8');
    const files = readdirSync(GUIDES)
      .filter((file) => file.endsWith('.ts') && file !== 'index.ts')
      .map((file) => file.slice(0, -'.ts'.length));
    expect(files.filter((name) => !index.includes(`from './${name}.js'`))).toEqual([]);
  });
});
