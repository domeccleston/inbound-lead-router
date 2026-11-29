# inbound-lead-router

[![CI](https://github.com/domeccleston/inbound-lead-router/actions/workflows/ci.yml/badge.svg)](https://github.com/domeccleston/inbound-lead-router/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Routes Contact Sales form submissions to the right Cal.com booking link on submit. Qualification and territory rules live in a single TypeScript file ([`src/config/routing.ts`](src/config/routing.ts)), round-robin is handled by Cal.com team links, and CRM/Slack sync runs asynchronously via Trigger.dev.

No database required. Deploys to Vercel.

## Quickstart

Requires [Bun](https://bun.sh/) 1.2+. Works locally with mock data and no API keys.

```bash
git clone https://github.com/domeccleston/inbound-lead-router.git
cd inbound-lead-router
bun install
bun run dev
```

Open http://localhost:3000 to test the routing outcomes interactively, or call `/r` directly with `?is_test=1` to inspect the JSON decision without redirecting or triggering side effects:

```bash
curl -s "http://localhost:3000/r?email=ada@stripe.com&first_name=Ada&is_test=1" | jq .
```

## How it works

```mermaid
flowchart LR
  Form[Form / GET /r] --> Gate[Skip free/edu + redirects]
  Gate --> Lookup[Enrich + Attio owner]
  Lookup --> Rules[src/config/routing.ts]
  Rules -->|Qualified / Owned| Cal[303 to Cal.com]
  Rules -->|Fallback| Thanks[303 to thanks.html]
  Rules -.-> Worker[Trigger.dev: CRM + Slack]
```

1. **Sync redirect (`GET /r`, `POST /submit`).** Skips personal and academic email domains, resolves safe canonical domain redirects before enrichment, looks up company data and any existing CRM account owner in parallel within `SYNC_ENRICHMENT_BUDGET_MS` (default `2500ms`), and redirects qualified or already-owned accounts to Cal.com with name, email, and a deterministic `lead_uuid` prefilled.
2. **Async workers (`trigger/`).** Trigger.dev tasks handle Attio CRM upserts, Slack notifications, Cal.com booking webhooks (`POST /api/webhooks/cal`), and a second-pass deep enrichment for `unresolved` corporate misses. If the fast browser lookup missed a qualified company, the background pass flags it in Slack with the booking link for follow-up.

## Routing rules

Edit [`src/config/routing.ts`](src/config/routing.ts) to set qualification thresholds (`QUALIFICATION_CRITERIA`), territory Cal.com URLs, direct rep links (`REP_BOOKING_URLS`), and support or country exclusions:

```ts
export const QUALIFICATION_CRITERIA = {
  minEmployees: 100,
  minFundingUsd: 10_000_000,
  tier2MinEmployees: 30,
};
```

- **Country normalization & regions:** Full country names from enrichment providers (e.g. `"united states"`, `"united kingdom"`, `"canada"`, `"australia"`) and ISO-2 codes from `x-vercel-ip-country` are normalized in [`src/domain/country.ts`](src/domain/country.ts). Americas route to US segments, EMEA routes to EMEA segments, APAC routes to `APAC` (`APAC_BOOKING_URL`), and unknown countries use `DEFAULT_REGION` (default `"US"`).
- **Existing CRM owners:** If Attio reports an existing `account_owner` mapped in `REP_BOOKING_URLS`, the lead routes straight to that AE's booking link (bypassing size thresholds and enrichment misses) unless it's a support inquiry or excluded country.

Verify changes against tests and historical CSVs (`email,employees,funding,country,help`) before deploying:

```bash
bun run check
bun run backtest path/to/leads.csv
```

## Integrations

Copy `.env.example` to `.env` and enable what you use. Unconfigured integrations are skipped cleanly unless noted below.

| Integration | Variables | Behavior |
| --- | --- | --- |
| Form | `FALLBACK_SUCCESS_URL`, `SYNC_ENRICHMENT_BUDGET_MS` | Use `/` locally or redirect Tally/Typeform/Webflow to `GET /r?email=...` |
| Booking links | `US_*_BOOKING_URL`, `EMEA_*_BOOKING_URL`, `APAC_BOOKING_URL`, `DEFAULT_REGION` | Cal.com team links for round-robin; direct rep links in `src/config/routing.ts` |
| Enrichment | `ENRICHMENT_PROVIDER` (`pdl` \| `parallel` \| `mock`), `PDL_API_KEY`, `PARALLEL_API_KEY` | Mock fixtures locally; Parallel polls async task results and powers `unresolved` background recovery |
| Attio | `ATTIO_API_KEY` | Sync owner lookup on `/r`. Async upserts (**requires Trigger.dev**) skip Company creation for free/academic emails, link Person → Company, attach idempotent `[lead:<uuid>]` routing notes and `[cal:<originalBookingUid>]` booking notes, and assign `account_owner` on initial booking only if empty |
| Cal.com webhook | `CAL_WEBHOOK_SECRET`, `CAL_WEBHOOK_SECRETS` | `POST /api/webhooks/cal` (HMAC-SHA256 verified, keyed on `originalBookingUid` across reschedules; returns `503` if `TRIGGER_SECRET_KEY` is unset so Cal.com retries instead of dropping bookings) |
| Slack | `SLACK_BOT_TOKEN`, `SLACK_LEADS_CHANNEL_ID`, `SLACK_MEETINGS_CHANNEL_ID`, `SLACK_SHADOW_*` | Lead, missed-booking, and meeting alerts; verifies Slack API `ok: true` |
| Trigger.dev | `TRIGGER_SECRET_KEY`, `TRIGGER_PROJECT_REF` | **Required for Attio writes, deep enrichment, and Cal.com booking sync.** Deploy tasks with `bun run trigger:deploy` |

## Deployment and safety guards

Deploy to Vercel using [`api/index.ts`](api/index.ts) and [`vercel.json`](vercel.json):

```bash
vercel deploy
```

- **Production test/demo gate:** In `ENVIRONMENT=production`, `?is_test=1` (returns `403`) and the `/` demo page (returns `404`) are disabled unless `ROUTER_TEST_TOKEN` is set and passed via the `x-router-test-token` header or `test_token` query param. Both stay open in non-production environments for effortless local testing.
- **CRM & Slack write guards:** Production Attio writes and production Slack posts are skipped unless `ENVIRONMENT=production`. Shadow-mode Slack posts (`SLACK_SHADOW_*`) are permitted in non-production environments when `INBOUND_MODE=shadow` so you can validate shadow traffic in Slack without unlocking Attio writes.
- **Two-key live worker gate:** Background workers stay in `shadow` mode (no CRM writes) until both `INBOUND_MODE=live` and `INBOUND_LIVE_ENABLED=true` are set.
- **Optional delivery monitor:** Uncomment the schedule in [`.github/workflows/watchdog.yml`](.github/workflows/watchdog.yml) and set `WATCHDOG_SLACK_BOT_TOKEN` (`xoxb-*`) to alert if production lead or meeting messages go silent during business hours.

## Structure

```text
src/config/routing.ts      Territories, thresholds, rep links, exclusions
src/domain/                Country normalization, qualification, tiers, routing, UUIDv8 dedupe
src/integrations/          Enrichment (PDL + Parallel async polling), Attio, Cal.com HMAC, Slack, Trigger.dev
src/app.ts                 Hono routes (/, /r, /submit, /api/webhooks/cal, /health)
api/index.ts               Vercel Functions adapter
public/                    Interactive demo (non-prod / token-gated) and fallback page
trigger/                   Trigger.dev lead and Cal.com booking tasks + unit tests
scripts/                   RFC-4180 CSV backtester and GitHub Actions Slack watchdog
```

## License

[MIT](LICENSE)
