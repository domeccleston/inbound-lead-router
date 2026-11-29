# Inbound Lead Router

A lightweight, fork-and-deploy inbound lead router that cuts enterprise speed-to-lead from days to seconds.

Instead of a heavy rule-engine framework or a database-backed routing suite, this template keeps your qualification and territory logic in **one plain TypeScript file** ([`src/config/routing.ts`](src/config/routing.ts)), uses **Cal.com team links** for round-robin, and optionally fans out CRM writes, Slack alerts, and booking attribution to **Trigger.dev**.

```text
Contact Form (built-in HTML or Tally/Typeform redirect → GET /r)
   │
   ├─ Skip enrichment for free-mail & academic domains
   ├─ Resolve canonical domain (follows HTTP redirects before lookup)
   ├─ Parallel lookups:
   │    ├─ Real-time company enrichment (PDL / Parallel / Mock)
   │    └─ Existing CRM account owner (Attio, lazy member cache)
   ├─ Evaluate pure routing rules (qualification, tier, owner override, territory)
   │
   ├─ 303 Redirect → Rep's Cal.com link / Team round-robin / Fallback page
   └─ Async dispatch (Trigger.dev) → Upsert CRM + Slack + Cal.com booking webhook
```

## Why this design

- **Plain TypeScript over rule DSLs**: Edit `src/config/routing.ts`, run `bun test`, and replay historical CSVs with `bun run backtest`.
- **Zero database required**: Cal.com team links handle round-robin distribution; your CRM remains the source of truth for existing account owners.
- **Built-in `?is_test=1` dry-run mode**: Append `?is_test=1` to any `/r` URL (or click *Dry-run JSON* on the built-in form) to inspect the exact routing decision without redirecting or triggering CRM/Slack writes.
- **Explicit `unresolved` tier**: Separates corporate enrichment misses (`unresolved`) from free-mail/small companies (`Tier 3`) so you can measure enrichment coverage in structured logs.
- **Safe by default**: Non-GET Attio writes and production Slack posts are skipped unless `ENVIRONMENT=production`. Background workers also require both `INBOUND_MODE=live` and `INBOUND_LIVE_ENABLED=true`.
- **Deterministic lead IDs**: External submission IDs hash to a deterministic UUIDv8 so browser refreshes never create duplicate leads across Trigger, Attio, and Cal.com.

## 2-minute local quickstart (no API keys required)

Requires [Bun](https://bun.sh/) 1.2+.

```bash
bun install
cp .env.example .env
bun run check        # typecheck + unit & HTTP tests
bun run dev          # http://localhost:3000
```

Open <http://localhost:3000> to use the built-in interactive demo. It includes one-click presets for every routing outcome—US/EMEA territories, funding-qualified startups, existing CRM account-owner stickiness, Tier 2/3 fallbacks, free-mail & academic skips, unresolved enrichment misses, support exclusions, and internal QA overrides—calling `GET /r?is_test=1` live alongside the option to follow the real `303` redirect.

Or test the redirect endpoint directly (compatible with Tally / Typeform / Webflow redirects):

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
| **Attio account owner & CRM upsert** | Set `ATTIO_API_KEY` (and `ENVIRONMENT=production` for writes) | Skips owner lookup & CRM writes |
| **Cal.com booking webhook** | Point Cal webhook to `POST /api/webhooks/cal` and set `CAL_WEBHOOK_SECRET` | Returns `503` until configured |
| **Slack notifications** | Set `SLACK_BOT_TOKEN` + channel IDs (and `ENVIRONMENT=production`) | Logs skipped message locally |
| **Trigger.dev workers** | Set `TRIGGER_SECRET_KEY` + `TRIGGER_PROJECT_REF` and run `bun run trigger:deploy` | Runs inline Slack fallback only |

## Deploying to Vercel

[`api/index.ts`](api/index.ts) and [`vercel.json`](vercel.json) are preconfigured for Vercel Functions:

```bash
vercel deploy
```

Set your environment variables in Vercel Project Settings. Keep `ENVIRONMENT=staging` and `INBOUND_MODE=shadow` on Preview deployments so PR previews never touch production CRM records or live Slack channels.

## Repository layout

```text
src/
  config/routing.ts        # Qualification thresholds, territories, rep booking URLs
  domain/email.ts          # Domain extraction, free/academic filters, deterministic UUIDv8
  domain/qualification.ts  # Tier assignment (1/2/3/unresolved), booking & CRM eligibility
  domain/routing.ts        # Pure routing evaluator + structured decision logger
  integrations/            # Enrichment, Attio, Cal.com HMAC, Slack, Trigger.dev
  app.ts                   # Hono HTTP routes (/ , /r, /submit, /api/webhooks/cal, /health)
trigger/
  process-lead.ts          # Durable post-submit CRM + Slack workflow
  process-cal-booking.ts   # Durable Cal.com booking lifecycle workflow
scripts/
  backtest-routing.ts      # Historical CSV routing simulator
```

## License

MIT
