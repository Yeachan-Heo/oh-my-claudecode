/**
 * The `omc ci-evidence` commands. Each returns its exit code: 0 on success, 2 on a refused input (no output file is
 * written then). The commands run only when the owner types them; nothing calls them from a hook.
 */
export type CiEvidenceLog = (line: string) => void;
export interface ChallengeOptions {
    bundlePath: string;
    outPath: string;
    /** OMC state root that holds the nonce journal; the project's state root by default. */
    omcRoot?: string;
    now?: number;
    log?: CiEvidenceLog;
}
/** `omc ci-evidence challenge`: issues the challenge for a verified bundle and journals its nonce. */
export declare function ciEvidenceChallenge(options: ChallengeOptions): number;
export interface SignOptions {
    bundlePath: string;
    challengePath: string;
    keyPath: string;
    /** Policy of the bundle; the evidence is collected again with it before signing. */
    policyPath: string;
    outPath: string;
    omcRoot?: string;
    now?: number;
    ghBinary?: string;
    log?: CiEvidenceLog;
}
/** `omc ci-evidence sign`: signs a challenged bundle after a fresh collection reproduces its digest. */
export declare function ciEvidenceSign(options: SignOptions): number;
export interface VerifyOptions {
    bundlePath: string;
    signedPath: string;
    publicKeyPath: string;
    log?: CiEvidenceLog;
}
/** `omc ci-evidence verify`: exit 0 when the signed record verifies for the bundle, 1 otherwise. */
export declare function ciEvidenceVerify(options: VerifyOptions): number;
export interface CollectOptions {
    policyPath: string;
    run: string;
    attempt: string;
    outPath: string;
    /** Time the result age is measured from; the current time by default. */
    now?: number;
    /** The gh executable; the default looks it up on PATH. */
    ghBinary?: string;
    log?: CiEvidenceLog;
}
/** `omc ci-evidence collect`: writes the canonical evidence bundle of one passing push run. */
export declare function ciEvidenceCollect(options: CollectOptions): number;
