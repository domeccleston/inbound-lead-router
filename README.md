# Inbound Lead Router

[![CI](https://github.com/domeccleston/inbound-lead-router/actions/workflows/ci.yml/badge.svg)](https://github.com/domeccleston/inbound-lead-router/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Route qualified enterprise leads straight from your Contact Sales form to the right rep's **Cal.com** booking link in under a second—using plain TypeScript you own, test, and deploy to Vercel.

No database. No visual workflow builder. One config file ([`src/config/routing.ts`](src/config/routing.ts)).

---

## Try it locally (30 seconds, no API keys)

Requires [Bun](https://bun.sh/) 1.2+.

```bash
git clone https://github.com/domeccleston/inbound-lead-router.git
cd inbound-lead-router
bun install
bun run dev
```

Open **http://localhost:3000** to try the interactive demo. It includes one-click presets for every routing outcome—US/EMEA territories, existing CRM owner stickiness, funding-qualified startups, free-mail/academic skips, enrichment misses, and support exclusions—using built-in mock data.

Or query the redirect endpoint directly in dry-run mode (`?is_test=1` returns JSON without redirecting or firing side effects):

```bash
curl -s "http://localhost:3000/r?email=ada@stripe.com&first_name=Ada&is_test=1" | jq .
```

---

## How it works

```mermaid
flowchart LR
  Form["Form submit<br/>(Built-in or Tally/Typeform)"] --> Gate["Skip free/edu<br/>+ resolve redirects"]
  Gate --> Lookup["Parallel lookup<br/>Enrich + CRM Owner"]
  Lookup --> Rules["src/config/routing.ts"]
  Rules -->|Qualified| Cal["303 → Cal.com<br/>(Owner or Team Link)"]
  Rules -->|Not qualified| Thanks["303 → Thank-you page"]
  Rules -.->|Async| Worker["Trigger.dev (optional)<br/>Deep enrich · CRM · Slack"]
```

1. **Fast redirect path** (`GET /r` or `POST /submit`): Skips enrichment for personal/academic emails, resolves canonical domains, runs real-time company enrichment + existing CRM owner lookup in parallel, and redirects qualified leads straight to Cal.com (pre-filled with name, email, and a deterministic `lead_uuid`).
2. **Optional async workers** ([`trigger/`](trigger/)): Handles CRM upserts, Slack alerts, Cal.com booking webhooks (`POST /api/webhooks/cal`), and second-pass deep enrichment—automatically flagging missed enterprise buyers in Slack with their booking link if the fast browser lookup missed them.

---

## Customize your routing rules

All business logic lives in [`src/config/routing.ts`](src/config/routing.ts):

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

Edit thresholds, territories, direct rep links (`REP_BOOKING_URLS`), or support/domain exclusions, then verify before deploying:

```bash
bun run check                       # typecheck + unit & HTTP tests
bun run backtest path/to/leads.csv  # replay historical leads (email,employees,funding,country,help)
```

---

## Connect your stack

Copy `.env.example` to `.env` and enable only what you need. Everything degrades gracefully when unset.

| Component | Environment variables | Notes |
| --- | --- | --- |
| **Form** | `FALLBACK_SUCCESS_URL` | Use the built-in form at `/` or redirect Tally/Typeform/Webflow to `GET /r?email=...` |
| **Booking links** | `US_ENTERPRISE_BOOKING_URL`, etc. | Cal.com team links handle round-robin; set direct rep links in `src/config/routing.ts` |
| **Enrichment** | `ENRICHMENT_PROVIDER` (`pdl` \| `parallel` \| `mock`), `PDL_API_KEY`, `PARALLEL_API_KEY` | Defaults to `mock` locally; `PARALLEL_API_KEY` also enables async deep-enrichment recovery |
| **CRM (Attio)** | `ATTIO_API_KEY` | Looks up existing `account_owner`, upserts company/person, assigns owner on booking only if empty |
| **Cal.com webhook** | `CAL_WEBHOOK_SECRET`, `CAL_WEBHOOK_SECRETS` | Point Cal.com webhooks to `POST /api/webhooks/cal` (HMAC-SHA256 verified, reschedule-safe) |
| **Slack** | `SLACK_BOT_TOKEN`, `SLACK_LEADS_CHANNEL_ID`, `SLACK_MEETINGS_CHANNEL_ID` | Lead, missed-booking recovery, and meeting alerts |
| **Background jobs** | `TRIGGER_SECRET_KEY`, `TRIGGER_PROJECT_REF` | Optional durable execution via `bun run trigger:deploy` |

---

## Deploy safely to Vercel

[`api/index.ts`](api/index.ts) and [`vercel.json`](vercel.json) work with Vercel out of the box:

```bash
vercel deploy
```

**Built-in safety guards** prevent preview deployments and local runs from touching production data:

- **CRM & Slack writes** are skipped unless `ENVIRONMENT=production`.
- **Background workers** default to `shadow` mode (read-only + alerts sent to `SLACK_SHADOW_*` channels) until both `INBOUND_MODE=live` and `INBOUND_LIVE_ENABLED=true` are set.
- **Silent-failure monitoring** (optional): uncomment the schedule in [`.github/workflows/watchdog.yml`](.github/workflows/watchdog.yml) and set `WATCHDOG_SLACK_BOT_TOKEN` to get business-hours alerts if production lead or meeting notifications ever stop arriving.

---

## Project structure

```text
src/
  config/routing.ts          # Territories, thresholds, rep booking links, exclusions
  domain/                    # Pure qualification, tiering (1/2/3/unresolved), routing, UUIDv8 dedupe
  integrations/              # Enrichment, Attio, Cal.com HMAC, Slack, Trigger.dev
  app.ts                     # Hono routes (/, /r, /submit, /api/webhooks/cal, /health)
api/index.ts                 # Vercel Functions adapter
public/                      # Interactive demo UI + fallback thank-you page
trigger/                     # Optional Trigger.dev tasks (lead processing + Cal.com bookings)
scripts/                     # CSV routing backtester + GitHub Actions Slack watchdog
```

## License

[MIT](LICENSE)
