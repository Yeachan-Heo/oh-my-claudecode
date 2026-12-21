/**
 * Trusted-consumer coverage assessment for verification receipts.
 *
 * A receipt declares checks; it does not carry the workflow's policy. The
 * caller owns that policy and passes it in. This function compares exact
 * command strings, reuses the receipt's own freshness rules, and, when the
 * policy names live commands, requires the declared `live-ui-verified`
 * verdict. It executes nothing and inspects no artifact. Acceptance does not
 * authenticate actors or prove that a command ran or that a UI was used.
 */
import { z } from 'zod';
import {
  validateVerificationReceipt,
  verificationReceiptFreshnessReason,
  type VerificationReceipt,
  type VerificationReceiptReason,
} from './receipt.js';

/** Caller-owned required coverage. Never sourced from the untrusted receipt. */
export interface TrustedVerificationRequirements {
  /** Exact, nonblank command strings: at least one, no duplicates. */
  readonly requiredCommands: readonly string[];
  /** Exact live-evidence commands; when present, nonempty and unique. */
  readonly liveCommands?: readonly string[];
}

const command = z.string().refine(
  (value) => value.length > 0 && value === value.trim(),
  { message: 'trusted commands must be nonblank without enclosing whitespace' },
);

const requirementsSchema = z.object({
  requiredCommands: z.array(command).min(1).refine(
    (commands) => new Set(commands).size === commands.length,
    { message: 'required commands must be unique' },
  ),
  liveCommands: z.array(command).min(1).refine(
    (commands) => new Set(commands).size === commands.length,
    { message: 'live commands must be unique' },
  ).optional(),
}).strict();

export type VerificationAssessmentReason =
  | VerificationReceiptReason
  | 'invalid-policy'
  | 'missing-required-checks'
  | 'missing-live-checks'
  | 'live-verdict-required';

export type VerificationAssessment =
  | { readonly accepted: true; readonly receipt: VerificationReceipt }
  | {
      readonly accepted: false;
      readonly reason: VerificationAssessmentReason;
      /** Trusted commands without an exact declared check; empty otherwise. */
      readonly missingCommands: readonly string[];
    };

const NO_MISSING_COMMANDS: readonly string[] = Object.freeze([]);

/**
 * Assess declared receipt checks against an explicit trusted policy.
 *
 * Receipt and context failures from the existing receipt helpers take
 * precedence, so a stale or mismatched receipt never reaches policy coverage.
 * Every receipt check is already schema-bound to `executed: true` and
 * `exitCode: 0`, so an exact command match is a successful declared check.
 */
export function assessVerificationReceipt(
  value: unknown,
  currentContext: unknown,
  trustedRequirements: unknown,
): VerificationAssessment {
  const validated = validateVerificationReceipt(value);
  if (!validated.valid) {
    return { accepted: false, reason: validated.reason, missingCommands: NO_MISSING_COMMANDS };
  }
  const freshness = verificationReceiptFreshnessReason(validated.receipt, currentContext);
  if (freshness !== null) {
    return { accepted: false, reason: freshness, missingCommands: NO_MISSING_COMMANDS };
  }
  const requirements = requirementsSchema.safeParse(trustedRequirements);
  if (!requirements.success) {
    return { accepted: false, reason: 'invalid-policy', missingCommands: NO_MISSING_COMMANDS };
  }

  const receipt = validated.receipt;
  const declaredCommands = new Set(receipt.checks.map((check) => check.command));
  const missingRequired = requirements.data.requiredCommands.filter(
    (required) => !declaredCommands.has(required),
  );
  if (missingRequired.length > 0) {
    return { accepted: false, reason: 'missing-required-checks', missingCommands: missingRequired };
  }

  const liveCommands = requirements.data.liveCommands;
  if (liveCommands) {
    const missingLive = liveCommands.filter((required) => !declaredCommands.has(required));
    if (missingLive.length > 0) {
      return { accepted: false, reason: 'missing-live-checks', missingCommands: missingLive };
    }
    if (receipt.verdict !== 'live-ui-verified') {
      return {
        accepted: false,
        reason: 'live-verdict-required',
        missingCommands: NO_MISSING_COMMANDS,
      };
    }
  }

  return { accepted: true, receipt };
}
