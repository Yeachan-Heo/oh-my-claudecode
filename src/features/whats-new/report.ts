/**
 * Pure decision report for `omc whats-new`: which switches are offered for a decision and
 * which are blocked by a missing requirement. An entry answered `on` or `off` is not listed;
 * `later` keeps it on offer.
 */

import { getNotificationConfig, getReplyListenerPlatformConfig } from '../../notifications/config.js';
import { compareVersions } from '../../utils/semver-compare.js';
import type { WhatsNewBlocked, WhatsNewOffer, WhatsNewReport, WhatsNewReportInput, WhatsNewRequirement } from './types.js';

export function buildWhatsNewReport(input: WhatsNewReportInput): WhatsNewReport {
  const { manifest, ledger, currentVersion, requirementMet } = input;
  const offer: WhatsNewOffer[] = [];
  const blocked: WhatsNewBlocked[] = [];
  for (const entry of manifest) {
    if (entry.decision !== 'required') continue;
    const answer = ledger.answered[entry.id];
    if (answer === 'on' || answer === 'off') continue;
    if (entry.requires && !requirementMet(entry.requires)) {
      blocked.push({ id: entry.id, env: entry.env, summary: entry.summary, requires: entry.requires });
      continue;
    }
    offer.push({
      id: entry.id,
      env: entry.env,
      value: entry.value,
      summary: entry.summary,
      new: compareVersions(entry.since, ledger.seenVersion) > 0,
    });
  }
  return { currentVersion, seenVersion: ledger.seenVersion, offer, blocked };
}

/** Whether a requirement holds on this machine. Only presence is checked; no secret is read out. */
export function defaultRequirementMet(requirement: WhatsNewRequirement): boolean {
  switch (requirement) {
    case 'telegram-token':
      return Boolean(getReplyListenerPlatformConfig(getNotificationConfig())?.telegramBotToken);
  }
}
