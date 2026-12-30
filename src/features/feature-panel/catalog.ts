import * as code from './bundles/code.js';
import * as git from './bundles/git.js';
import * as planning from './bundles/planning.js';
import * as safety from './bundles/safety.js';
import * as memory from './bundles/memory.js';
import * as sessions from './bundles/sessions.js';
import * as cost from './bundles/cost.js';
import * as messages from './bundles/messages.js';
import * as longRunning from './bundles/long-running.js';
import * as teams from './bundles/teams.js';
import * as browser from './bundles/browser.js';
import * as models from './bundles/models.js';
import * as conflicts from './bundles/conflicts.js';
import { guides as guideFiles } from './guides/index.js';
import type { BundleEntry, Catalog, FeatureConflict, GuideFile, StandaloneEntry } from './types.js';

const departments = [code, git, planning, safety, memory, sessions, cost, messages, longRunning, teams, browser, models];

const bundles: BundleEntry[] = departments.flatMap((d) => [...d.bundles]);
const standalone: StandaloneEntry[] = departments.flatMap((d) => [...d.standalone]);
const pairs: FeatureConflict[] = [...conflicts.conflicts];

const hasOwn = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

function mergeInto<T>(into: Record<string, T>, from: Record<string, T>, what: string): void {
  for (const [id, value] of Object.entries(from)) {
    if (hasOwn(into, id)) throw new Error(`Duplicate ${what} in the guides: ${id}`);
    into[id] = value;
  }
}

const guides: GuideFile = { bundles: {}, features: {}, options: {} };
for (const file of guideFiles) {
  mergeInto(guides.bundles, file.bundles, 'bundle');
  mergeInto(guides.features, file.features, 'feature');
  mergeInto(guides.options, file.options, 'option');
}

const bundleIds = new Set<string>();
const homes = new Map<string, string>();
const claim = (feature: string, home: string): void => {
  const old = homes.get(feature);
  if (old !== undefined) throw new Error(`Feature ${feature} has two homes: ${old} and ${home}`);
  homes.set(feature, home);
};

for (const b of bundles) {
  if (bundleIds.has(b.id)) throw new Error(`Duplicate bundle id: ${b.id}`);
  bundleIds.add(b.id);
  for (const m of [...b.core, ...b.choices.flatMap((c) => c.of), ...b.addons]) claim(m.feature, `bundle ${b.id}`);
}
for (const s of standalone) claim(s.feature, 'standalone');

export const catalog: Catalog = { bundles, standalone, conflicts: pairs, guides };
