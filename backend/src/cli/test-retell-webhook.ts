/**
 * Sends one correctly signed Retell webhook to the local backend.
 * Unknown call id, so it records as ignored. No call, no money.
 */
import { createHmac } from "node:crypto";

const apiKey = (process.env["RETELL_API_KEY"] ?? "").trim();
if (!apiKey) {
  console.error("Missing RETELL_API_KEY in .env");
  process.exit(1);
}

const body = JSON.stringify({
  event: "call_ended",
  call: {
    call_id: "test_signed_unknown",
    call_status: "ended",
    duration_ms: 3000,
  },
});
const timestamp = String(Date.now());
const digest = createHmac("sha256", apiKey)
  .update(body)
  .update(timestamp)
  .digest("hex");

const res = await fetch("http://localhost:3100/api/webhooks/telephony/retell", {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-retell-signature": `v=${timestamp},d=${digest}`,
  },
  body,
});
console.log("Signed webhook status:", res.status);
process.exit(res.status === 204 ? 0 : 1);
