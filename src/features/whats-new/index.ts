/**
 * Public entrypoint for the whats-new feature: the decision manifest, the ledger,
 * the report, the settings writer and the session-start notice.
 */

export { WHATS_NEW_MANIFEST } from './constants.js';
export type {
  WhatsNewAnswer,
  WhatsNewBlocked,
  WhatsNewDecision,
  WhatsNewEntry,
  WhatsNewLedger,
  WhatsNewOffer,
  WhatsNewReport,
  WhatsNewReportInput,
  WhatsNewRequirement,
} from './types.js';
export { ledgerPath, readLedger, writeLedger } from './ledger.js';
export {
  readUserSettingsEnv,
  SwitchConflictError,
  writeSwitchToUserSettings,
  writeUserSettingsEnv,
} from './record.js';
export { buildWhatsNewReport, defaultRequirementMet } from './report.js';
export { whatsNewNotice } from './notice.js';
