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
  Rules -->|Qualified| Cal[303 to Cal.com]
  Rules -->|Fallback| Thanks[303 to thanks.html]
  Rules -.-> Worker[Trigger.dev: CRM + Slack]
```

1. **Sync redirect (`GET /r`, `POST /submit`).** Skips personal and academic email domains, follows domain redirects before enrichment, looks up company data and any existing CRM account owner in parallel, and redirects qualified leads to Cal.com with name, email, and a deterministic `lead_uuid` prefilled.
2. **Async workers (`trigger/`).** Optional Trigger.dev tasks handle CRM upserts, Slack notifications, Cal.com booking webhooks (`POST /api/webhooks/cal`), and a second-pass deep enrichment. If the fast browser lookup missed a qualified company, the background pass flags it in Slack with the booking link for follow-up.

## Routing rules

Edit [`src/config/routing.ts`](src/config/routing.ts) to set qualification thresholds, territory Cal.com URLs, direct rep links (`REP_BOOKING_URLS`), and support or domain exclusions:

```ts
export const QUALIFICATION_CRITERIA = {
  minEmployees: 100,
  minFundingUsd: 10_000_000,
};

export function resolveTerritory(country: string | null, employees: number | null) {
  const isUS = country?.toUpperCase() === "US";
  if (isUS) {
    if ((employees ?? 0) >= 500) return { segment: "US Enterprise", bookingUrl: urls["US Enterprise"] };
    if ((employees ?? 0) >= 200) return { segment: "US Mid-market", bookingUrl: urls["US Mid-market"] };
    return { segment: "US SMB", bookingUrl: urls["US SMB"] };
  }
  return (employees ?? 0) >= 250
    ? { segment: "EMEA Enterprise", bookingUrl: urls["EMEA Enterprise"] }
    : { segment: "EMEA SMB", bookingUrl: urls["EMEA SMB"] };
}
```

Verify changes against tests and historical CSVs (`email,employees,funding,country,help`) before deploying:

```bash
bun run check
bun run backtest path/to/leads.csv
```

## Integrations

Copy `.env.example` to `.env` and enable what you use. Unconfigured integrations are skipped cleanly.

| Integration | Variables | Behavior |
| --- | --- | --- |
| Form | `FALLBACK_SUCCESS_URL` | Use `/` or redirect Tally/Typeform/Webflow to `GET /r?email=...` |
| Booking links | `US_ENTERPRISE_BOOKING_URL`, etc. | Cal.com team links for round-robin; direct rep links in `src/config/routing.ts` |
| Enrichment | `ENRICHMENT_PROVIDER` (`pdl` \| `parallel` \| `mock`), `PDL_API_KEY`, `PARALLEL_API_KEY` | Mock fixtures locally; `PARALLEL_API_KEY` enables async second-pass enrichment |
| Attio | `ATTIO_API_KEY` | Existing owner lookup, company/person upsert, assigns owner on booking only if empty |
| Cal.com webhook | `CAL_WEBHOOK_SECRET`, `CAL_WEBHOOK_SECRETS` | `POST /api/webhooks/cal` (HMAC-SHA256 verified, keyed on original booking UID across reschedules) |
| Slack | `SLACK_BOT_TOKEN`, `SLACK_LEADS_CHANNEL_ID`, `SLACK_MEETINGS_CHANNEL_ID` | Lead, missed-booking, and meeting alerts |
| Trigger.dev | `TRIGGER_SECRET_KEY`, `TRIGGER_PROJECT_REF` | Deploy background tasks with `bun run trigger:deploy` |

## Deployment and safety guards

Deploy to Vercel using [`api/index.ts`](api/index.ts) and [`vercel.json`](vercel.json):

```bash
vercel deploy
```

- CRM and Slack writes are skipped unless `ENVIRONMENT=production`.
- Background workers stay in `shadow` mode (no CRM writes; Slack sent to `SLACK_SHADOW_*`) until both `INBOUND_MODE=live` and `INBOUND_LIVE_ENABLED=true` are set.
- Optional delivery monitor: uncomment the schedule in [`.github/workflows/watchdog.yml`](.github/workflows/watchdog.yml) and set `WATCHDOG_SLACK_BOT_TOKEN` (`xoxb-*`) to alert if production lead or meeting messages go silent during business hours.

## Structure

```text
src/config/routing.ts      Territories, thresholds, rep links, exclusions
src/domain/                Qualification, tiers (1/2/3/unresolved), routing, UUIDv8 dedupe
src/integrations/          Enrichment, Attio, Cal.com HMAC, Slack, Trigger.dev
src/app.ts                 Hono routes (/, /r, /submit, /api/webhooks/cal, /health)
api/index.ts               Vercel Functions adapter
public/                    Interactive demo and fallback page
trigger/                   Optional Trigger.dev lead and Cal.com booking tasks
scripts/                   CSV backtester and GitHub Actions Slack watchdog
```

## License

[MIT](LICENSE)
