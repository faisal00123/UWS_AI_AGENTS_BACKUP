# Deploy Checklist

Short operational notes for the Render + Neon deployment. Add items here as
they come up; keep it factual and free of secrets (never paste connection
strings, API keys or tokens into this file).

## Database SSL

- `DATABASE_URL` must use `sslmode=verify-full`.
- The **owner** edits this value directly in the Render dashboard
  (Environment → `DATABASE_URL`). Do not commit the real URL anywhere — not
  here, not in git, not in CI logs.

## Keep-alive limits (Render Free)

A scheduled GitHub Actions workflow (`.github/workflows/keepalive.yml`) pings
`GET /api/health` every 10 minutes to reduce idle sleep. Know its limits:

- **GitHub cron can be delayed or skipped.** Scheduled runs are not
  guaranteed to fire on time, and the workflow may not run at all during
  GitHub incidents or high load.
- **Render Free still sleeps** between pings, and the instance **restarts on
  every deploy** — the first request after either will be slow.
- **This is NOT sufficient for live phone calls.** A keep-alive ping reduces
  cold starts but cannot eliminate them. Production calling requires a **paid
  Render instance** (or another always-on host).

## Enabling the keep-alive workflow

1. Push the workflow to `main` (it is picked up automatically from
   `.github/workflows/keepalive.yml`).
2. Open the repo on GitHub → **Actions** tab → select **keepalive** →
   **Run workflow** to trigger it manually once.
3. Verify a green run, then confirm the schedule appears on the workflow's
   overview page (next scheduled run time). Check back after ~10–20 minutes
   for the first cron-triggered run.

## Required environment variables (names only)

Set these in the Render dashboard (Environment → Environment Groups/Variables).
Values are entered there and never in this file or in git. Render env changes
require a **redeploy** to take effect.

Source of truth: the `EnvSchema` zod schema in `backend/src/core/config.ts`.
Every key **not** listed below has a safe built-in default — nothing else is
required to boot, and an unknown/invalid value fails the boot with the exact
key named (never a silent fallback).

**Core**

- `NODE_ENV` — `production` on Render. Enables the strict database and
  session gates (development runs with ergonomic auto-init instead).
- `PUBLIC_BASE_URL` — the exact public HTTPS base of this service:
  `https://uws-ai-agent-backend.onrender.com` (no trailing slash). Every
  webhook URL below is derived from it, so it must match the real host.
- `PORT` — must equal the Render service port / health-check port
  (the container image defaults to `3100`).
- `SESSION_SECRET` — required in production (64+ chars).
- `DATABASE_URL` — see "Database SSL" above. When set (Neon), SQLite is
  not used at all.
- `DATABASE_PATH` — leave unset with `DATABASE_URL`; only the SQLite
  fallback reads it (container default `/app/data/uws.sqlite`, which lives
  on the `/app/data` volume).
- `DB_INIT_CONFIRM` — **leave unset** (defaults to `false`). Only the owner
  may ever deliberately set it to `1` for a first-time schema init.
- `SESSION_TTL_HOURS` (optional, default `12`), `DB_POOL_MAX` (default `5`),
  `DB_STATEMENT_TIMEOUT_MS` (default `15000`), `LOG_LEVEL` (default `info`),
  `LOG_REDACT` (default `true` — keep on: it redacts secrets from logs).

**Telephony — Twilio (`TELEPHONY_PROVIDER=twilio`)**

- `TELEPHONY_PROVIDER` (`twilio` | `cloudyvoice` | `mock`)
- `TELEPHONY_ACCOUNT_SID`
- `TELEPHONY_AUTH_TOKEN`
- `TELEPHONY_FROM_NUMBER` (E.164)

**Telephony — CloudyVoice SIP gateway (`TELEPHONY_PROVIDER=cloudyvoice`)**

- `SIP_GATEWAY_BASE_URL`
- `SIP_GATEWAY_API_TOKEN`
- `SIP_GATEWAY_EVENT_SECRET`
- `SIP_GATEWAY_TIMEOUT_MS` (optional)

**Duplex live-call bridge**

- `DUPLEX_ENABLED`
- `DUPLEX_MAX_CALL_SECONDS`
- `DUPLEX_MAX_UTTERANCE_MS`
- `DUPLEX_SILENCE_MS`
- `DUPLEX_VAD_THRESHOLD`

**Speech (STT / TTS)**

- `STT_PROVIDER`, `STT_API_KEY`, `STT_MODEL`
- `TTS_PROVIDER`, `TTS_API_KEY`, `TTS_MODEL`
- `SPEECH_LANGUAGE`, `SPEECH_VOICE` (optional: `SPEECH_VOICE_UR` for Urdu)

**AI**

- `AI_PROVIDER`, `AI_API_KEY`, `AI_MODEL`, `AI_BASE_URL` (optional)

**Outreach limits (safeguards)**

- `HARD_DAILY_CALL_LIMIT`, `HARD_DAILY_BUDGET_MINOR`
- `LEAD_RETRY_LIMIT` (default `2`, `0` disables the per-lead ceiling),
  `LEAD_RETRY_WINDOW_DAYS` (default `7`)
- `OPERATING_MODE` — **leave at the default `simulation`**. Live calling is
  enabled in-app through the owner's GO LIVE flow (typed confirmation +
  fresh re-authentication + provider verification), never by env alone.

Defaults keep the system in **simulation mode**: no real call is placed
unless the mode is live AND outreach is not paused AND no emergency stop is
active.

**Owner bootstrap (first boot only)**

- `OWNER_EMAIL`, `OWNER_PASSWORD` — the setup step (`src/cli/setup.ts`,
  run by the container) creates the owner account when none exists. If
  `OWNER_PASSWORD` is unset a strong random password is generated and
  printed **once** into the Render logs — set both explicitly to avoid
  digging it out of logs. The owner must change the password at first sign-in.

**Discovery (lead sources)**

- `DISCOVERY_PROVIDER` — `overpass` (default choice: free, keyless),
  `geoapify`, `osm_local` (offline dataset) or `mock`.
- `DISCOVERY_API_KEY` — only for a generic third-party directory provider;
  **not** needed for `overpass`, `osm_local` or `geoapify` (each has its own
  key rule — requiring it there would misreport a working setup).
- `GEOAPIFY_API_KEY` — only when `DISCOVERY_PROVIDER=geoapify`; without it
  discovery reports `unconfigured` honestly and does no I/O.
- `DISCOVERY_OVERPASS_URL`, `DISCOVERY_OVERPASS_FALLBACK_URLS` (optional) —
  override the Overpass endpoint pool (fallbacks comma-separated); the
  built-in mirror pool is used when unset.

**WhatsApp Cloud API (optional — webhook URL below)**

- `WHATSAPP_PROVIDER`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`,
  `WHATSAPP_APP_SECRET`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`,
  `WHATSAPP_BUSINESS_ACCOUNT_ID`
- `WHATSAPP_TEMPLATE_NAME_PORTFOLIO`, `WHATSAPP_TEMPLATE_LANGUAGE`
  (default `en`) — required before any live portfolio share (a missing
  template blocks the send before any counter is spent).

**Email notifications (optional)**

- `SMTP_HOST`, `SMTP_PORT` (default `587`), `SMTP_USER`, `SMTP_PASS`,
  `MAIL_FROM`, `NOTIFY_OWNER_EMAIL`

**Backups (recommended)**

- `BACKUP_ENABLED`, `BACKUP_PASSPHRASE`, `BACKUP_INTERVAL_HOURS` (default
  `24`), `BACKUP_RETENTION_DAYS` (default `30`), `BACKUP_DIR` (default
  `./data/backups` → on the container volume), `RESTORE_TEST_INTERVAL_DAYS`
  (default `7`).
- Offsite to Cloudflare R2 (optional): `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
  `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `R2_PREFIX`, `R2_ENDPOINT`,
  `BACKUP_TRIGGER_SECRET`.
- Quotas the doctor checks (optional): `DB_SIZE_QUOTA_MB` (default `500`),
  `DB_LATENCY_BUDGET_MS` (default `500`), `BACKUP_STORAGE_QUOTA_MB`
  (default `10240`).

**Business + optional hardening (defaults are fine to start)**

- `BUSINESS_TIMEZONE` (default `Asia/Karachi` — the calling window is
  evaluated in it), `BUSINESS_NAME`, `BUSINESS_WEBSITE`.
- Login lockout: `LOGIN_MAX_ATTEMPTS` (5), `LOGIN_WINDOW_MINUTES` (15),
  `LOGIN_LOCK_MINUTES` (15); password hashing `SCRYPT_N` (16384).
- Adapter resilience: `ADAPTER_RETRY_ATTEMPTS` (2),
  `ADAPTER_RATE_LIMIT_PER_MIN` (60).

## Webhook URLs to configure (base `https://uws-ai-agent-backend.onrender.com`)

**Twilio** (console → Phone Numbers → the number used for outbound):

- Voice webhook (when someone answers / inbound call), **GET**:
  `https://uws-ai-agent-backend.onrender.com/api/webhooks/telephony/twilio/voice`
- Status callback, **POST**:
  `https://uws-ai-agent-backend.onrender.com/api/webhooks/telephony/twilio`
- The duplex Media Stream URL (`wss://…/api/media`) is generated and signed
  by the app inside the TwiML answer — do not configure it by hand.

**CloudyVoice SIP gateway** (point the gateway at the backend):

- Answer (TwiML), **GET**:
  `https://uws-ai-agent-backend.onrender.com/api/webhooks/telephony/gateway/answer`
- Call events / status, **POST**:
  `https://uws-ai-agent-backend.onrender.com/api/webhooks/telephony/gateway/events`
- SIP media bridge (generated per call, signed — not hand-configured):
  `wss://uws-ai-agent-backend.onrender.com/api/gateway/media`

**WhatsApp Cloud API** (optional), **GET + POST**:
`https://uws-ai-agent-backend.onrender.com/api/webhooks/whatsapp`
(GET is the verify-token handshake, POST carries messages/receipts.)

All webhooks are signature-verified; a forged or unsigned payload is refused
with 401 and never touches the database.

## How to add consent (required before any call)

The consent gate cannot be bypassed: without recorded consent every call is
blocked with `needs_review`. Recording stays **off** (no-recording design) —
there is no recording webhook to configure.

- **In the UI:** open the lead → **Timeline** → record an interaction →
  set **kind = `consent`** (owner or staff) → save. The interaction is
  audited (`interaction.record`).
- **Via API:** `POST /api/leads/{id}/interactions` (authenticated, CSRF)
  with body `{"kind": "consent", "summary": "…"}`.
- Consent is per lead and append-only; a later opt-out/suppression still
  outranks it.

## Go-live test order (do these in order; stop at any failure)

1. **Deploy in simulation** (default) and confirm `GET /api/health` is green;
   the owner dashboard shows the telephony integration as configured.
2. **Enable the `call` channel** in settings and pick a lead you own.
3. **Record consent** for that lead (kind = `consent`, see above).
4. **Allowlist your own phone** — owner only, requires CSRF + fresh re-auth:
   `POST /api/telephony/test-call/allowlist` `{"phoneE164": "+…"}` (or the
   allowlist UI). Verify it appears in `GET /api/telephony/test-call/allowlist`.
5. **Rehearsal test call** — `POST /api/telephony/test-call`
   `{"businessId": "…"}`. In simulation this walks the FULL guard and shows
   `simulated: true`: nothing is dialled. An unlisted number is refused with
   `blocked_by_safeguard` before any attempt row exists.
6. **STOP ALL drill** — press STOP ALL, confirm the response's `hangup`
   counts (active calls hung up at the provider; state flip happens first),
   confirm new dials are blocked, then resume.
7. **GO LIVE** — owner flow: typed confirmation + re-auth + provider
   verification probe. This is the first point at which a real call is even
   possible.
8. **One real test call to your allowlisted number** — confirm the call row
   moves to a terminal status via the status callback and shows duration;
   confirm the transcript/timeline interaction appears on the lead.
9. **Verify the safeguards hold live:** daily cap (`HARD_DAILY_CALL_LIMIT`),
   per-lead retry ceiling (`LEAD_RETRY_LIMIT` per `LEAD_RETRY_WINDOW_DAYS`),
   and the calling window (Mon–Fri hours in settings) each refuse with their
   own `blockedCode`.
10. Only after 1–9 pass, allow normal outreach. If anything behaves oddly at
    any point: **STOP ALL** first, investigate second.
