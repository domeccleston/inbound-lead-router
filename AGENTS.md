# AGENTS.md — Agent-Native Setup & Adaptation Guide

This repository is an open-source, production-tested reference implementation for **inbound lead routing**. It is designed to be forked and adapted directly into a startup's own repository by a human GTM engineer working alongside a coding agent (Claude Code, Cursor, Codex, Grok Bot, etc.).

Follow this workflow when asked to install, customize, or adapt this router for a specific company.

---

## 1. Architecture Boundaries (Read Before Editing)

| Path | Responsibility | Safe to customize? |
|---|---|---|
| `src/config/routing.ts` | Single source of truth for qualification thresholds (`QUALIFICATION_CRITERIA`), territory segments (`resolveTerritory`), Cal.com team links (`getSegmentUrls`), direct rep links (`REP_BOOKING_URLS`), internal QA domains, support exclusions, and country exclusions. | **Yes — primary edit target.** |
| `src/domain/` | Pure, side-effect-free domain logic: country normalization (`country.ts`), free/edu email filtering (`email.ts`), qualification & tiering (`qualification.ts`), routing decision engine & deterministic UUIDv8 (`routing.ts`). | **Edit carefully; update `src/domain/routing.test.ts` with any rule change.** |
| `src/integrations/` | External adapters: enrichment (`enrichment.ts` — PDL, Parallel async polling, mock fixtures, SSRF-safe redirect resolver), CRM (`attio.ts`), booking webhooks (`cal.ts`), Slack (`slack.ts`), Trigger.dev dispatch (`trigger.ts`). | **Swap adapters here if using a different CRM, scheduler, or enrichment vendor.** |
| `trigger/` | Durable async workers (`process-lead.ts`, `process-cal-booking.ts`) handling CRM upserts, Slack alerts, deep enrichment recovery for `unresolved` corporate misses, and booking lifecycle sync. | **Update when swapping CRM/scheduler or changing async workflows.** |
| `src/app.ts` & `api/index.ts` | Hono HTTP routes (`/`, `/thanks.html`, `/r`, `/submit`, `/api/webhooks/cal`, `/health`) + Vercel Functions entrypoint (`vercel.json`). | **Keep sync path fast; never add blocking CRM/Slack writes here.** |
| `scripts/` | `backtest-routing.ts` (RFC-4180 CSV backtester for historical leads) and `channel-watchdog.ts` (business-hours Slack silence monitor). | **Use `bun run backtest` to validate rule changes before deploy.** |

---

## 2. Non-Negotiable Production Invariants

Do **not** break these guarantees when adapting the repo:

1. **Never block the 303 redirect on CRM or Slack.** Sync enrichment + CRM owner lookup must stay under `SYNC_ENRICHMENT_BUDGET_MS` (default `2500ms`) via `AbortController`. All CRM writes, Slack alerts, and deep enrichment belong in `trigger/`.
2. **Never create CRM Company records or assign owners for free/academic emails.** Free-mail (`gmail.com`, etc.) and `.edu` leads are gated in `src/domain/email.ts` and skipped during Company creation in `src/integrations/attio.ts`.
3. **Preserve existing CRM account owners.** If an account already has an owner mapped in `REP_BOOKING_URLS`, route straight to that rep (bypassing size thresholds and enrichment misses) unless it's a support inquiry or excluded country.
4. **Keep fallback redirects PII-free.** Non-qualified redirects to `FALLBACK_SUCCESS_URL` must only forward safe attribution params (`lead_uuid`, `utm_*`, `ref`).
5. **Respect shadow mode & production write guards.** Default to `INBOUND_MODE=shadow` (posts to `SLACK_SHADOW_*`, zero CRM writes) until the user explicitly approves going live. Production Attio writes and production Slack posts also require `ENVIRONMENT=production`.
6. **Keep SSRF and webhook security intact.** Do not bypass manual redirect hop validation in `src/integrations/enrichment.ts`, HMAC-SHA256 verification in `src/integrations/cal.ts`, or `ROUTER_TEST_TOKEN` gating on `/` and `?is_test=1` in production.

---

## 3. Discovery Interview (Ask Before Writing Code)

Before modifying files for a new company, ask the user for these 6 inputs (skip any they already provided):

1. **Qualification & Tiers:** What employee count, funding, or other criteria qualify a lead for instant booking vs. fallback? Are there product-support form values or excluded countries?
2. **Territories & Rep Links:** What regions/segments exist (e.g., US Enterprise / Mid-market / SMB, EMEA, APAC), what are the round-robin booking URLs, and which AEs need direct links in `REP_BOOKING_URLS` for existing-account sticky routing?
3. **CRM Stack:** Are they using **Attio** (default, with `account_owner` on `companies`), **HubSpot**, or **Salesforce**?
4. **Booking Scheduler:** Are they using **Cal.com** (default) or another scheduler (Calendly, Chili Piper, HubSpot Meetings)?
5. **Enrichment Provider:** Are they using **PDL**, **Parallel**, **mock** (for local dev), or another provider/warehouse lookup?
6. **Form Source & Rollout Mode:** Where do leads submit (Tally, Typeform, Webflow, custom Next.js form), what is `FALLBACK_SUCCESS_URL`, and are they starting in **shadow mode** (`INBOUND_MODE=shadow`)?

---

## 4. Vendor-Agnostic Adaptation Playbooks

### A. Customizing Rules & Territories (Same Stack)
1. Edit `QUALIFICATION_CRITERIA`, `REP_BOOKING_URLS`, `ALWAYS_BOOK_EMAIL_DOMAINS`, `PRODUCT_HELP_VALUES`, `EXCLUDED_AUTOBOOK_COUNTRIES`, and `resolveTerritory()` in `src/config/routing.ts`.
2. Update `.env.example` / `.env` with the real `*_BOOKING_URL` values and `DEFAULT_REGION`.
3. Add or update test cases in `src/domain/routing.test.ts` covering every new segment boundary.

### B. Swapping the CRM (Attio → HubSpot or Salesforce)
1. Create a new adapter in `src/integrations/` (e.g., `hubspot.ts` or `salesforce.ts`) implementing the same surface used by `src/app.ts` and `trigger/`:
   - Fast sync owner lookup by domain (must accept an `AbortSignal` so it respects `SYNC_ENRICHMENT_BUDGET_MS`).
   - Async idempotent Company + Contact/Person upsert (skipping Company creation for free-mail domains and preserving curated company names).
   - Paginated/idempotent note or activity logging keyed by `[lead:<uuid>]` / `[cal:<uid>]` (create-before-delete).
   - Initial booking owner assignment only when currently empty.
2. Wire the new adapter into `src/app.ts`, `trigger/process-lead.ts`, and `trigger/process-cal-booking.ts`.
3. Add unit tests in `src/integrations/integrations.test.ts` verifying free-mail safety, owner preservation, and idempotency.

### C. Swapping the Scheduler (Cal.com → Calendly / HubSpot / Chili Piper)
1. Update booking URL query-param prefill logic (`name`, `email`, `lead_uuid` / UTM tracking) where redirect URLs are constructed.
2. Replace HMAC verification and payload normalization in `src/integrations/cal.ts` to match the new scheduler's webhook signature and reschedule/cancel lineage fields.
3. Update `POST /api/webhooks/cal` (or add a new webhook route) in `src/app.ts` and `trigger/process-cal-booking.ts`.

### D. Swapping Enrichment (PDL / Parallel → Clearbit / Apollo / Warehouse)
1. Add a new provider branch in `src/integrations/enrichment.ts` returning `CompanyEnrichment` (`name`, `employees`, `funding`, `industry`, `country`, `canonicalDomain`).
2. Pass the `AbortSignal` through to all `fetch` calls and preserve the bounded LRU cache + SSRF-safe canonical domain resolver.

---

## 5. Verification & Safe Rollout Checklist

Run all checks after making changes and before deploying:

```bash
# 1. Typecheck + full unit test suite (32+ tests across domain, HTTP, integrations, workers, scripts)
bun run check

# 2. Dry-run routing decisions locally without side effects
bun run dev
curl -s "http://localhost:3000/r?email=ada@stripe.com&first_name=Ada&is_test=1" | jq .

# 3. Backtest rule changes against historical leads CSV (email,employees,funding,country,help)
bun run backtest path/to/historical-leads.csv
```

### Deployment Sequence (Vercel + Trigger.dev)
1. **Stage in shadow mode first:** Deploy to Vercel (`vercel deploy`) and Trigger.dev (`bun run trigger:deploy`) with `ENVIRONMENT=staging`, `INBOUND_MODE=shadow`, and `SLACK_SHADOW_*` configured. Verify routing decisions and Slack shadow logs against real test submissions.
2. **Lock down prod test endpoints:** Set a strong `ROUTER_TEST_TOKEN` before switching to `ENVIRONMENT=production` (gates `/` and `?is_test=1`).
3. **Flip to live:** Set `ENVIRONMENT=production` and `INBOUND_MODE=live` only after the user verifies shadow-mode accuracy and backtest distribution.
4. **Enable monitoring (optional):** Uncomment the schedule in `.github/workflows/watchdog.yml` and configure `WATCHDOG_SLACK_BOT_TOKEN` to alert on business-hours lead/meeting silence.
