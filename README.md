# Inbound Lead Router

[![CI](https://github.com/domeccleston/inbound-lead-router/actions/workflows/ci.yml/badge.svg)](https://github.com/domeccleston/inbound-lead-router/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A lightweight, fork-and-deploy inbound lead router that cuts enterprise speed-to-lead from days to seconds.

Instead of a heavy rule-engine framework or a database-backed routing suite, this template keeps your qualification and territory logic in **one plain TypeScript file** ([`src/config/routing.ts`](src/config/routing.ts)), delegates round-robin to **Cal.com team links**, and optionally fans out deep enrichment recovery, CRM upserts, and booking attribution to **Trigger.dev**.

```mermaid
flowchart LR
  subgraph Sync["Sync Fast Path (single HTTP request)"]
    F["Contact Form / GET /r\n(UUIDv8 dedupe)"] --> D["Domain Gate\n(free/edu skip + canonical redirect)"]
    D --> E["Company Enrich\n(PDL / Parallel / Mock)"]
    D --> O["Attio Owner\n(cached lookup)"]
    E --> R["evaluateLeadRoute()\nsrc/config/routing.ts"]
    O --> R
    R -->|Qualified / Owner| CAL["303 → Cal.com\n(Owner or Team RR)"]
    R -->|Fallback / Support| THX["303 → thanks.html"]
    R -->|"?is_test=1"| JSON["200 JSON Dry-run"]
  end

  subgraph Async["Async Side Effects (Trigger.dev — shadow/live gated)"]
    R -.-> PL["process-lead\n(deep enrich + needsBookingOutreach)"]
    PL --> CRM["Attio + Slack\n(ENVIRONMENT=production guarded)"]
    CAL --> WH["POST /api/webhooks/cal\n(HMAC-SHA256)"]
    WH --> PC["process-cal-booking\n(reschedule lineage + owner if empty)"]
    PC --> CRM
  end
```

## Production lessons encoded here

- **Plain TypeScript over rule DSLs**: Edit [`src/config/routing.ts`](src/config/routing.ts), run `bun test`, and replay historical CSVs with `bun run backtest` before shipping a territory change.
- **Zero database required**: Cal.com team links handle round-robin distribution; your CRM stays the source of truth for existing account owners.
- **Two-speed enrichment + `needsBookingOutreach` recovery**: Fast browser lookups inevitably miss email-only domains and stealth companies. When [`trigger/process-lead.ts`](trigger/process-lead.ts) runs deeper async enrichment and discovers a missed lead actually qualified, it flags `needsBookingOutreach: true` in Slack with the resolved Cal.com booking link for immediate SDR follow-up.
- **Non-clobbering owner assignment & reschedule lineage**: [`trigger/process-cal-booking.ts`](trigger/process-cal-booking.ts) keys meetings on `originalBookingUid` (so Cal.com reschedules never create duplicate records), preserves optional `?booked-by=...` SDR attribution, and sets `account_owner` **only if currently empty**.
- **Explicit `unresolved` tier**: Separates corporate enrichment misses (`unresolved`) from free-mail and small companies (`Tier 3`) so you can measure enrichment coverage directly from structured decision logs.
- **Built-in `?is_test=1` dry-run mode**: Append `?is_test=1` to any `/r` URL to inspect the exact routing decision as JSON without redirecting or firing CRM/Slack side effects.
- **Deterministic lead IDs**: External submission IDs hash to a deterministic UUIDv8 so browser refreshes never create duplicate leads across forms, Trigger.dev, Attio, and Cal.com.
- **Independent silent-failure watchdog**: A workflow runner showing zero failed runs does not prove leads are arriving. [`.github/workflows/watchdog.yml`](.github/workflows/watchdog.yml) + [`scripts/channel-watchdog.ts`](scripts/channel-watchdog.ts) runs independently in GitHub Actions (zero servers/DBs), tracks business-hours active minutes, filters out shadow/test noise, escalates silence exponentially, and posts automatic recovery alerts.

## 2-minute local quickstart (no API keys required)

Requires [Bun](https://bun.sh/) 1.2+.

```bash
bun install
cp .env.example .env
bun run check        # strict TypeScript check + 18 unit/HTTP tests
bun run dev          # http://localhost:3000
```

Open <http://localhost:3000> to use the built-in interactive demo. It includes 14 one-click presets covering every outcome—US/EMEA territories, funding-qualified startups, CRM owner stickiness, Tier 2/3 fallbacks, free-mail & academic skips, unresolved enrichment misses, support exclusions, non-US `.org` exclusions, and internal QA overrides—all calling `GET /r?is_test=1` live.

*(Note: default redirect URLs in `src/config/routing.ts` point to placeholder `cal.com/team/acme-sales/*` links until you set your real Cal.com URLs in `.env`.)*

Test the redirect endpoint directly (compatible with Tally, Typeform, Webflow, or HubSpot form redirects):

```bash
curl -s "http://localhost:3000/r?email=ada@stripe.com&first_name=Ada&is_test=1" | jq .
```

## Backtest routing changes before shipping

```bash
bun run backtest                  # runs against built-in sample leads
bun run backtest path/to/leads.csv
```

Expected CSV columns: `email,employees,funding,country,help`.

## Connecting external tools

| Integration | How to enable | What happens if unset |
| --- | --- | --- |
| **Company enrichment** | Set `ENRICHMENT_PROVIDER=pdl` + `PDL_API_KEY` (or `parallel` + `PARALLEL_API_KEY`) | Uses built-in mock fixtures |
| **Deep async recovery** | Set `PARALLEL_API_KEY` (optional `DEEP_ENRICHMENT_PROCESSOR=base`) | Skips second-pass enrichment |
| **Attio owner & CRM upsert** | Set `ATTIO_API_KEY` (and `ENVIRONMENT=production` for writes) | Uses mock owner in `mock` mode; skips writes |
| **Cal.com booking webhook** | Point Cal webhook to `POST /api/webhooks/cal` and set `CAL_WEBHOOK_SECRET` | Returns `503` until configured |
| **Slack notifications** | Set `SLACK_BOT_TOKEN` + channel IDs (and `ENVIRONMENT=production`) | Logs skipped message locally |
| **Trigger.dev workers** | Set `TRIGGER_SECRET_KEY` + `TRIGGER_PROJECT_REF`, run `bun run trigger:deploy` | Runs inline Slack fallback only |
| **Silent-failure watchdog** | Set `WATCHDOG_SLACK_BOT_TOKEN` (`xoxb-*`) + channel vars and uncomment `schedule:` in `watchdog.yml` | No-ops cleanly |

## Deploying safely (Shadow → Live cutover)

[`api/index.ts`](api/index.ts) and [`vercel.json`](vercel.json) are preconfigured for Vercel Functions:

```bash
vercel deploy
```

Recommended rollout sequence:

1. **Preview / staging**: Keep `ENVIRONMENT=staging`, `INBOUND_MODE=shadow`, and `INBOUND_LIVE_ENABLED=false`. Non-GET CRM writes are suppressed and alerts route only to `SLACK_SHADOW_*` channels.
2. **Verify native deliveries**: Submit real test leads and Cal.com bookings; inspect structured `inbound_routing_decision` logs and shadow Slack output.
3. **Cut over to live**: Set `ENVIRONMENT=production`, `INBOUND_MODE=live`, and `INBOUND_LIVE_ENABLED=true` on Production only.
4. **Enable the independent watchdog**: Uncomment the cron schedule in [`.github/workflows/watchdog.yml`](.github/workflows/watchdog.yml) and configure `WATCHDOG_SLACK_BOT_TOKEN` so silent upstream failures alert within one business window.

## Repository layout

```text
api/
  index.ts                 # Vercel Functions entrypoint (hono/vercel)
public/
  index.html               # Minimal interactive demo (14 presets + live inspector)
  thanks.html              # Fallback thank-you page
src/
  config/routing.ts        # Qualification thresholds, territories, rep booking URLs
  domain/email.ts          # Domain extraction, free/academic filters, deterministic UUIDv8
  domain/qualification.ts  # Tier assignment (1/2/3/unresolved), booking & CRM eligibility
  domain/routing.ts        # Pure routing evaluator, deep recovery, structured logger
  integrations/            # Enrichment (fast + deep), Attio, Cal.com HMAC, Slack, Trigger.dev
  app.ts                   # Hono routes (/, /r, /submit, /api/webhooks/cal, /health)
trigger/
  process-lead.ts          # Durable post-submit workflow + needsBookingOutreach recovery
  process-cal-booking.ts   # Durable Cal.com booking lifecycle + non-clobbering owner assign
scripts/
  backtest-routing.ts      # Historical CSV routing simulator
  channel-watchdog.ts      # Independent business-hours Slack delivery watchdog
.github/workflows/
  ci.yml                   # Typecheck + unit tests + backtest CI
  watchdog.yml             # 15-minute silent-failure monitor (uses actions/cache)
```

## License

[MIT](LICENSE)
