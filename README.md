# inbound-lead-router

[![CI](https://github.com/domeccleston/inbound-lead-router/actions/workflows/ci.yml/badge.svg)](https://github.com/domeccleston/inbound-lead-router/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Routes Contact Sales form submissions to the right Cal.com booking link on submit. Qualification and territory rules live in a single TypeScript file ([`src/config/routing.ts`](src/config/routing.ts)), round-robin is handled by Cal.com team links, and CRM/Slack sync runs asynchronously via Trigger.dev. No database required; deploys to Vercel.

> **Reference implementation, not a generic framework.** This repo is extracted from real production inbound routing setups and is intentionally opinionated around **Hono, Cal.com, Attio, Slack, Trigger.dev, and PDL/Parallel**. It is meant to be read, forked, and adapted to your own stack and rules rather than installed as a plug-and-play library.

## Adapt with an AI Agent

This repo ships with [`AGENTS.md`](AGENTS.md) so you can hand it directly to Claude Code, Cursor, Codex, or Grok Bot to adapt into your own stack (territories, thresholds, HubSpot/Salesforce, Calendly, or custom enrichment) while preserving production invariants like non-blocking 303 redirects, shadow-mode rollout, and free-mail CRM guards:

```text
Read AGENTS.md in this repo, ask me the discovery questions to map our territories,
qualification rules, CRM, and scheduler, then adapt the router and verify with
`bun run check` and `bun run backtest`.
```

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

1. **Sync redirect (`GET /r`, `POST /submit`).** Skips personal and academic email domains, resolves safe canonical domain redirects manually (validating hosts and resolved IPs before each hop), looks up company data and any existing CRM account owner in parallel under an `AbortController` budget (`SYNC_ENRICHMENT_BUDGET_MS`, default `2500ms`), and redirects qualified or already-owned accounts to Cal.com with name, email, and a deterministic `lead_uuid` prefilled. Background CRM/Slack dispatch never blocks the 303 redirect, and fallback redirects only forward non-PII attribution params (`lead_uuid`, `utm_*`, `ref`).
2. **Async workers (`trigger/`).** Trigger.dev tasks handle Attio CRM upserts, Slack notifications, Cal.com booking webhooks (`POST /api/webhooks/cal`), and a second-pass deep enrichment for `unresolved` corporate misses. If the fast browser lookup missed a qualified company, the background pass posts a prefilled Cal.com recovery link (with `name`, `email`, and `metadata[lead_uuid]`) in Slack for AE follow-up.

## Routing rules

Edit [`src/config/routing.ts`](src/config/routing.ts) to set qualification thresholds (`QUALIFICATION_CRITERIA`), territory Cal.com URLs, direct rep links (`REP_BOOKING_URLS`), and support or country exclusions:

```ts
export const QUALIFICATION_CRITERIA = {
  minEmployees: 100,
  minFundingUsd: 10_000_000,
  tier2MinEmployees: 30,
};
```

- **Country normalization & regions:** Full country names from enrichment providers (e.g. `"united states"`, `"united kingdom"`, `"bulgaria"`, `"australia"`) and ISO-2 codes from `x-vercel-ip-country` are normalized in [`src/domain/country.ts`](src/domain/country.ts). Americas route to US segments, EMEA routes to EMEA segments, APAC routes to `APAC` (`APAC_BOOKING_URL`), and unknown countries use `DEFAULT_REGION` (default `"US"`).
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
| Attio | `ATTIO_API_KEY` | Expects a workspace-member attribute slug `account_owner` on `companies` (see `ACCOUNT_OWNER_ATTRIBUTE_SLUG` in `src/integrations/attio.ts`). Sync owner lookup on `/r`. Async upserts (**requires Trigger.dev**) skip Company creation for free/academic emails, preserve existing Company names, link Person → Company, upsert paginated plaintext `[lead:<uuid>]` / `[cal:<uid>]` notes (create-before-delete), and assign `account_owner` on initial booking only if empty |
| Cal.com webhook | `CAL_WEBHOOK_SECRET`, `CAL_WEBHOOK_SECRETS` | `POST /api/webhooks/cal` (HMAC-SHA256 verified, filters internal/organizer attendees, tracks booking lineage across chained reschedules and cancellations; returns `503` if `TRIGGER_SECRET_KEY` is unset so Cal.com retries instead of dropping bookings) |
| Slack | `SLACK_BOT_TOKEN`, `SLACK_LEADS_CHANNEL_ID`, `SLACK_MEETINGS_CHANNEL_ID`, `SLACK_SHADOW_*` | Lead, missed-booking, and meeting alerts; verifies Slack API `ok: true` |
| Trigger.dev | `TRIGGER_SECRET_KEY`, `TRIGGER_PROJECT_REF` | **Required for Attio writes, deep enrichment, and Cal.com booking sync.** Deploy tasks with `bun run trigger:deploy` |

## Deployment and safety guards

Deploy to Vercel using [`api/index.ts`](api/index.ts) and [`vercel.json`](vercel.json):

```bash
vercel deploy
```

- **Production test/demo gate:** All routes (including `/` and `/thanks.html`) run through the Hono handler (`vercel.json`), so there is no static CDN bypass. In `ENVIRONMENT=production`, `?is_test=1` (returns `403`) and the `/` demo page (returns `404`) are disabled unless `ROUTER_TEST_TOKEN` is set and passed via `x-router-test-token` header or `test_token` query param. Both stay open in non-production environments for effortless local testing.
- **Shadow mode & write guards:** Background workers default to `INBOUND_MODE=shadow` (posting to `SLACK_SHADOW_*` without CRM writes) until `INBOUND_MODE=live` is explicitly set. Production Attio writes and production Slack posts additionally require `ENVIRONMENT=production`.
- **Optional delivery monitor:** Uncomment the schedule in [`.github/workflows/watchdog.yml`](.github/workflows/watchdog.yml) and set `WATCHDOG_SLACK_BOT_TOKEN` (`xoxb-*`) plus channel/threshold `vars.*` to alert if production lead or meeting messages go silent during business hours.

## Structure

```text
AGENTS.md                  Agent-native setup, discovery interview, vendor swap playbooks, and rollout guards
src/config/routing.ts      Territories, thresholds, rep links, exclusions
src/domain/                Country normalization, qualification, tiers, routing, UUIDv8 dedupe
src/integrations/          Enrichment (PDL + Parallel async polling, SSRF-safe redirects), Attio, Cal.com HMAC, Slack, Trigger.dev
src/views/                 Bundled interactive demo UI (non-prod / token-gated) and fallback page
src/app.ts                 Hono routes (/, /thanks.html, /r, /submit, /api/webhooks/cal, /health)
api/index.ts               Vercel Functions adapter
trigger/                   Trigger.dev lead and Cal.com booking tasks + unit tests
scripts/                   RFC-4180 CSV backtester and GitHub Actions Slack watchdog
```

## License

[MIT](LICENSE)
