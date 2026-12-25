/**
 * Free Retell connection proof. Fetches the agent record only.
 * No call is placed, no money is spent, API key is never printed.
 */
import { createRetellAdapter } from "../adapters/telephony/retell.ts";

const apiKey = (process.env["RETELL_API_KEY"] ?? "").trim();
const agentId = (process.env["RETELL_AGENT_ID"] ?? "").trim();
const fromNumber = (process.env["TELEPHONY_FROM_NUMBER"] ?? "").trim();

if (!apiKey || !agentId) {
  console.error("Missing RETELL_API_KEY or RETELL_AGENT_ID in .env");
  process.exit(1);
}

const adapter = createRetellAdapter({ apiKey, agentId, fromNumber });
const status = await adapter.status();
console.log(
  "Adapter state:",
  status.state,
  "| implementation:",
  status.implementation,
);

const ping = await adapter.ping!();
console.log("Ping ok:", ping.ok);
console.log("Detail:", ping.detail);
console.log(
  fromNumber ?
    "From number set. Ready to dial."
  : "From number empty. System ready, waiting on SIM env swap.",
);
process.exit(ping.ok ? 0 : 1);
