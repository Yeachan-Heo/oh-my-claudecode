/* global process, console */
/**
 * Owner probe, not a test: sends one image to a real QQ chat through sendQqMedia. Run after `npm run build`:
 *
 *   OMC_CHANNEL_MEDIA=1 OMC_QQBOT_APP_ID=... OMC_QQBOT_CLIENT_SECRET=... \
 *   PROBE_QQ_CHAT=c2c:<openid> PROBE_MEDIA_URL=https://<host>/image.png node scripts/probe-qq-media.mjs
 *
 * The credentials are read from the environment and never printed. The result is printed as JSON and the exit code is
 * 0 when the platform accepted the message.
 */

import { sendQqMedia } from "../dist/notifications/platforms/qq-media.js";

const chat = process.env.PROBE_QQ_CHAT ?? "";
const url = process.env.PROBE_MEDIA_URL ?? "";
if (chat === "" || url === "") {
  console.error("set PROBE_QQ_CHAT (c2c:<openid> or group:<openid>) and PROBE_MEDIA_URL (an https URL of a PNG)");
  process.exitCode = 2;
} else {
  const result = await sendQqMedia({ chat, url, kind: "image", env: process.env });
  console.log(JSON.stringify(result));
  process.exitCode = result.success ? 0 : 1;
}
