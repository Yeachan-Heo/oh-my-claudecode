// Fingerprint of the SessionStart context. One line per hook run goes to <omc root>/state/start-fingerprints.jsonl: for each
// section that went out in the run, its marker (the first line when it is a bracketed heading or an opening tag with its attributes (a bare tag takes the heading on the next line), up to 80
// characters, or the word (unlabelled)), its byte count, its sha256 and its position. No section body is written. The last
// START_FINGERPRINT_RUNS runs are kept.
//
// OMC_START_STABLE_FIRST=1 prints the sections whose hash held for the last STABLE_WINDOW runs before the others. It orders the
// sections that the budget has already selected, so the set of sections does not change; only the order of the output does.
//
// The idea (a byte-stable prefix, the variable part after it, and a detector that only reports) is from headroom,
// docs/content/docs/agent-orchestration.mdx (Apache-2.0). No text is copied.
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteFileSync } from './atomic-write.mjs';

export const START_FINGERPRINT_FILE = 'start-fingerprints.jsonl';
export const START_FINGERPRINT_RUNS = 50;
export const STABLE_WINDOW = 5;

const HEADING_PATTERN = /^\[[A-Za-z][^\]\n]{0,60}\]/;
const OPENING_TAG_PATTERN = /^<[A-Za-z][\w-]{0,40}(?:\s[^<>\n]*)?>/;
const MARKER_LIMIT = 80;

export function startFingerprintPath(omcRoot) {
  return join(omcRoot, 'state', START_FINGERPRINT_FILE);
}

// The marker of a section, from its first line: a bracketed heading, or an opening tag with its attributes (the tag of
// `<model-overlay name="...">` or `<session-restore kind="plan">`). A tag that names nothing of its block (a bare
// `<session-restore>`) takes the heading on the next non-empty line, so two blocks with the same tag get two markers. At most
// MARKER_LIMIT characters; anything else is written as a fixed word. The heading itself is stored, so a heading must not carry
// a secret.
export function sectionMarker(text) {
  const lines = String(text).split('\n');
  const first = lines[0].trim();
  const heading = HEADING_PATTERN.exec(first);
  if (heading) return heading[0];
  const tag = OPENING_TAG_PATTERN.exec(first);
  if (!tag) return '(unlabelled)';
  const next = lines.slice(1).map((line) => line.trim()).find((line) => line !== '');
  const named = next === undefined ? null : HEADING_PATTERN.exec(next);
  return (named ? `${tag[0]} ${named[0]}` : tag[0]).slice(0, MARKER_LIMIT);
}

export function sectionHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

// The sections of one run, in output order, as they are written to the file.
export function fingerprintSections(texts) {
  return texts.map((text, position) => ({
    marker: sectionMarker(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: sectionHash(text),
    position,
  }));
}

function isFingerprintSection(section) {
  return Boolean(section) && typeof section === 'object' && typeof section.marker === 'string' && typeof section.sha256 === 'string';
}

// The runs on file, oldest first. A line that is not a run, or a run with a section that is not a fingerprint, is left out.
export function readStartFingerprintRuns(file) {
  if (!existsSync(file)) return [];
  const runs = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const run = JSON.parse(line);
      if (run && Array.isArray(run.sections) && run.sections.every(isFingerprintSection)) runs.push(run);
    } catch {
      // A torn line is left out; the next run rewrites the file whole.
    }
  }
  return runs;
}

// Appends one run (the sections of the context it printed) and keeps the last START_FINGERPRINT_RUNS runs.
export function recordStartFingerprint(omcRoot, { sessionId, source, sections, now = new Date() }) {
  const file = startFingerprintPath(omcRoot);
  const run = {
    at: now.toISOString(),
    session: sessionId || null,
    source: source || null,
    sections: fingerprintSections(sections),
  };
  const runs = [...readStartFingerprintRuns(file), run].slice(-START_FINGERPRINT_RUNS);
  atomicWriteFileSync(file, `${runs.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
}

// The predicate of the sections whose hash is the same in each of the last STABLE_WINDOW runs. With fewer runs of history
// every section counts as variable.
export function stableSectionPredicate(runs) {
  const recent = runs.slice(-STABLE_WINDOW);
  if (recent.length < STABLE_WINDOW) return () => false;
  return (text) => {
    const marker = sectionMarker(text);
    const hash = sectionHash(text);
    return recent.every((run) => run.sections.some((section) => section.marker === marker && section.sha256 === hash));
  };
}

// The stable sections first, the others after; each group keeps its order.
export function orderStableFirst(texts, isStable) {
  return [...texts.filter((text) => isStable(text)), ...texts.filter((text) => !isStable(text))];
}

// The sections of the last runs as a report: for each marker, the runs that carry it, how many of them changed against the earlier
// run of the same source (a run without it, or with another hash, is a change), and the byte count and position of its latest appearance.
// A section is variable when it changed in the window. A variable section that stands before a stable one is a warning.
export function sectionReport(runs) {
  const entries = new Map();
  // Each source is compared with its own earlier run: startup, compact and resume carry different sections.
  const previousBySource = new Map();
  for (const run of runs) {
    const previous = previousBySource.get(run.source) ?? null;
    // A marker that repeats in one run gets a row for each occurrence: the second one is shown as "marker #2".
    const current = new Map();
    const occurrences = new Map();
    for (const section of run.sections) {
      const count = (occurrences.get(section.marker) ?? 0) + 1;
      occurrences.set(section.marker, count);
      current.set(count === 1 ? section.marker : `${section.marker} #${count}`, section);
    }
    for (const [key, section] of current) {
      const entry = entries.get(key) ?? { marker: key, present: 0, changed: 0, bytes: 0, position: 0 };
      entry.present += 1;
      if (previous && previous.get(key)?.sha256 !== section.sha256) entry.changed += 1;
      entry.bytes = section.bytes;
      entry.position = section.position;
      entries.set(key, entry);
    }
    // A section that was in the run before and is not in this one is a change too: its disappearance counts like a new hash.
    if (previous) {
      for (const key of previous.keys()) {
        if (!current.has(key)) entries.get(key).changed += 1;
      }
    }
    previousBySource.set(run.source, current);
  }
  const sections = [...entries.values()]
    .map((entry) => ({ ...entry, windowRuns: runs.length, variable: entry.changed > 0 }))
    .sort((a, b) => a.position - b.position || a.marker.localeCompare(b.marker));
  const warnings = [];
  for (const variable of sections.filter((section) => section.variable)) {
    for (const stable of sections.filter((section) => !section.variable)) {
      if (variable.position < stable.position) {
        warnings.push(`${variable.marker} varies between runs and stands before ${stable.marker}, which does not`);
      }
    }
  }
  return { sections, warnings };
}
