/**
 * 1Password references for the `omc secret` CLI and the notification helper. The implementation is in
 * scripts/lib/onepassword.mjs, which the PostToolUse hook also reads, so that the output of a command that used an item is masked.
 */
export {
  isOpReference,
  opRead,
  opTokenFile,
  type OpReadResult,
  type OpReadStatus,
} from "../../scripts/lib/onepassword.mjs";
