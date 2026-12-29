/**
 * Session-start notice behind OMC_WHATS_NEW_NOTICE=1: one line with the number of switches that
 * wait for a decision. Empty when the switch is off or nothing waits. Read-only: a malformed
 * ledger throws to the caller, which adds no notice.
 */
import { getRuntimePackageVersion } from '../../lib/version.js';
import { WHATS_NEW_MANIFEST } from './constants.js';
import { ledgerPath, readLedger } from './ledger.js';
import { buildWhatsNewReport, defaultRequirementMet } from './report.js';
export function whatsNewNotice() {
    if (process.env.OMC_WHATS_NEW_NOTICE !== '1')
        return '';
    const report = buildWhatsNewReport({
        manifest: WHATS_NEW_MANIFEST,
        ledger: readLedger(ledgerPath()),
        currentVersion: getRuntimePackageVersion(),
        requirementMet: defaultRequirementMet,
    });
    const count = report.offer.length;
    if (count === 0)
        return '';
    const waiting = count === 1 ? '1 new switch waits' : `${count} new switches wait`;
    return `${waiting} for a decision: /oh-my-claudecode:whats-new`;
}
