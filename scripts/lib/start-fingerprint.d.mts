export interface StartFingerprintSection {
  marker: string;
  bytes: number;
  sha256: string;
  position: number;
}

export interface StartFingerprintRun {
  at: string;
  session: string | null;
  source: string | null;
  sections: StartFingerprintSection[];
}

export interface SectionEntry {
  marker: string;
  present: number;
  changed: number;
  bytes: number;
  position: number;
  windowRuns: number;
  variable: boolean;
}

export interface SectionReport {
  sections: SectionEntry[];
  warnings: string[];
}

export const START_FINGERPRINT_FILE: string;
export const START_FINGERPRINT_RUNS: number;
export const STABLE_WINDOW: number;

export function startFingerprintPath(omcRoot: string): string;
export function sectionMarker(text: string): string;
export function sectionHash(text: string): string;
export function fingerprintSections(texts: string[]): StartFingerprintSection[];
export function readStartFingerprintRuns(file: string): StartFingerprintRun[];
export function recordStartFingerprint(
  omcRoot: string,
  options: { sessionId?: string | null; source?: string | null; sections: string[]; now?: Date },
): void;
export function stableSectionPredicate(runs: StartFingerprintRun[]): (text: string) => boolean;
export function orderStableFirst(texts: string[], isStable: (text: string) => boolean): string[];
export function sectionReport(runs: StartFingerprintRun[]): SectionReport;
