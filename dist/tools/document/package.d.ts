/**
 * The parts of a document package, read from its zip through the archive reader of archive-reader.ts. The reader checks
 * the entry count and the declared sizes; this module adds a limit on the parts of one document and parses each part.
 */
import { type OpenArchive } from '../archive-reader.js';
import { type XmlElement } from './xml.js';
/** Reads a part as its root element, or undefined when the package has no such part. */
export type PartLoader = (name: string) => Promise<XmlElement | undefined>;
/**
 * A loader for the parts of one package. Every read of one document shares the total limit and the element budget of
 * `elementLimit` elements in all.
 */
export declare function partLoader(archive: OpenArchive, elementLimit?: number): PartLoader;
/** A part that must exist: the error names the package kind. */
export declare function requirePart(load: PartLoader, name: string, kind: string): Promise<XmlElement>;
export interface Relationship {
    id: string;
    type: string;
    part: string;
}
/** The relationships of a part, read from its _rels part. A part without one has none. External targets are left out. */
export declare function relationshipsOf(load: PartLoader, source: string): Promise<Relationship[]>;
/**
 * The part a relationship target names, relative to the part that holds the relationship. A target that climbs above
 * the package root names no part, and the empty name is then reported as missing.
 */
export declare function resolvePart(source: string, target: string): string;
