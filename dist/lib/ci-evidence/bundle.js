/**
 * The CI evidence bundle: the canonical record of one passing push run, with the SHA-256 of its canonical bytes
 * (without the artifact_sha256 field) stored as artifact_sha256.
 */
import { canonicalJson, CiEvidenceError, isRecord, MAX_DOCUMENT_BYTES, sha256Hex } from './canonical.js';
function refuse(message) {
    throw new CiEvidenceError(`ci bundle: ${message}`);
}
/** Canonical text of the bundle, with its digest. Refuses a bundle over the document limit. */
export function sealBundle(body) {
    const text = canonicalJson({ ...body, artifact_sha256: sha256Hex(canonicalJson(body)) });
    if (Buffer.byteLength(text, 'utf8') > MAX_DOCUMENT_BYTES)
        refuse(`larger than ${MAX_DOCUMENT_BYTES} bytes`);
    return text;
}
/**
 * Parses a bundle file. The file must be the canonical form of its own fields, and artifact_sha256 must be the
 * digest of the rest. Any other byte, including white space, makes the bundle invalid.
 */
export function readBundle(text) {
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        refuse('not valid JSON');
    }
    if (!isRecord(parsed))
        refuse('must be a JSON object');
    if (typeof parsed.artifact_sha256 !== 'string' || typeof parsed.commit !== 'string')
        refuse('is missing artifact_sha256 or commit');
    if (typeof parsed.run_id !== 'number' || typeof parsed.attempt !== 'number')
        refuse('is missing run_id or attempt');
    if (canonicalJson(parsed) !== text)
        refuse('is not in canonical form');
    const { artifact_sha256: digest, ...body } = parsed;
    if (sha256Hex(canonicalJson(body)) !== digest)
        refuse('artifact_sha256 does not match the bundle');
    return parsed;
}
