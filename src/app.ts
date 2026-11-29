import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import {
  deterministicLeadUuid,
  extractDomainFromEmail,
  isFreeEmailDomain,
  isUniversityDomain,
} from "./domain/email";
import {
  evaluateLeadRoute,
  logRoutingDecision,
  type AccountOwner,
} from "./domain/routing";
import type { CompanyEnrichment } from "./domain/qualification";
import { lookupCompanyAccountOwner } from "./integrations/attio";
import {
  getCalSigningSecrets,
  isValidCalSignature,
  normalizeCalWebhook,
  type CalWebhookPayload,
} from "./integrations/cal";
import { enrichCompanyRealtime } from "./integrations/enrichment";
import { postSlackMessage } from "./integrations/slack";
import {
  dispatchBackgroundTask,
  resolveInboundMode,
} from "./integrations/trigger";

export interface RouterDeps {
  enrichCompany: (domain: string) => Promise<CompanyEnrichment>;
  lookupAccountOwner: (domain: string) => Promise<AccountOwner | null>;
  dispatchTask: typeof dispatchBackgroundTask;
  postSlack: typeof postSlackMessage;
}

const DEFAULT_DEPS: RouterDeps = {
  enrichCompany: enrichCompanyRealtime,
  lookupAccountOwner: lookupCompanyAccountOwner,
  dispatchTask: dispatchBackgroundTask,
  postSlack: postSlackMessage,
};

function appendQueryParams(baseUrl: string, params: URLSearchParams): string {
  const qs = params.toString();
  if (!qs) return baseUrl;
  return `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}${qs}`;
}

function readPublicFile(filename: string): string {
  return readFileSync(join(process.cwd(), "public", filename), "utf8");
}

export function createInboundApp(overrides: Partial<RouterDeps> = {}) {
  const deps: RouterDeps = { ...DEFAULT_DEPS, ...overrides };
  const app = new Hono();

  app.get("/health", (c) => c.json({ ok: true, mode: resolveInboundMode() }));

  app.get("/", (c) => c.html(readPublicFile("index.html")));
  app.get("/thanks.html", (c) => c.html(readPublicFile("thanks.html")));

  async function handleInboundSubmission(
    fields: Record<string, string>,
    ipCountry: string | null
  ) {
    const startTime = performance.now();
    const fallbackBase =
      process.env.FALLBACK_SUCCESS_URL || "/thanks.html";

    const isTest = fields.is_test === "1" || fields.is_test === "true";
    const email = (fields.email ?? "").trim();
    const leadUuid = deterministicLeadUuid("form", fields.id ?? fields.submission_id);

    const forwardParams = new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) {
      if (v && k !== "is_test") forwardParams.set(k, v);
    }
    forwardParams.set("lead_uuid", leadUuid);

    const fallbackUrl = appendQueryParams(fallbackBase, forwardParams);
    const domain = extractDomainFromEmail(email);

    if (!email || !domain) {
      return {
        isTest,
        status: 303 as const,
        redirectUrl: fallbackUrl,
        body: { error: "invalid_or_missing_email", wouldRedirectTo: fallbackUrl },
      };
    }

    const skipEnrichment =
      isFreeEmailDomain(domain) || isUniversityDomain(domain);

    const [enrichment, accountOwner] = skipEnrichment
      ? [
          {
            name: null,
            employees: null,
            funding: null,
            industry: null,
            country: null,
            canonicalDomain: null,
          },
          null,
        ]
      : await Promise.all([
          deps.enrichCompany(domain),
          deps.lookupAccountOwner(domain),
        ]);

    // If enrichment resolved a canonical domain different from email domain, check owner there too.
    const resolvedOwner =
      accountOwner ??
      (enrichment.canonicalDomain
        ? await deps.lookupAccountOwner(enrichment.canonicalDomain)
        : null);

    const decision = evaluateLeadRoute({
      leadUuid,
      email,
      domain,
      enrichment,
      accountOwner: resolvedOwner,
      help: fields.help,
      support: fields.support,
      ipCountry,
    });

    // Pass prospect info + lead_uuid into Cal.com prefill params
    const calParams = new URLSearchParams();
    const fullName = [fields.first_name, fields.last_name]
      .filter(Boolean)
      .join(" ")
      .trim();
    if (fullName) calParams.set("name", fullName);
    calParams.set("email", email);
    calParams.set("metadata[lead_uuid]", leadUuid);

    const finalUrl = decision.showBooking
      ? appendQueryParams(decision.bookingUrl, calParams)
      : fallbackUrl;

    const durationMs = performance.now() - startTime;
    logRoutingDecision(decision, { durationMs, isTest });

    // Side effects run asynchronously and never run in `?is_test=1` dry-run mode.
    let backgroundDispatch: { queued: boolean; runId: string | null } = {
      queued: false,
      runId: null,
    };

    if (!isTest && decision.sendToCrm) {
      backgroundDispatch = await deps.dispatchTask(
        "process-inbound-lead",
        {
          mode: resolveInboundMode(),
          leadUuid,
          email,
          firstName: fields.first_name ?? "",
          lastName: fields.last_name ?? "",
          companyName: enrichment.name ?? fields.company_name ?? "",
          domain: enrichment.canonicalDomain ?? domain,
          decision,
          enrichment,
          answers: { help: fields.help ?? "", notes: fields.notes ?? "" },
        },
        `inbound-lead:${leadUuid}`
      );

      // If Trigger.dev isn't configured, post a concise inline Slack alert (prod-guarded).
      if (!backgroundDispatch.queued) {
        await deps.postSlack(
          process.env.SLACK_LEADS_CHANNEL_ID,
          [
            `${decision.qualified ? "✅" : "ℹ️"} *Inbound lead*: ${enrichment.name ?? domain}`,
            `• *Email:* ${email}`,
            `• *Tier:* ${decision.tierLabel} (${decision.qualificationReason})`,
            `• *Route:* ${decision.accountOwnerEmail ? `Owner (${decision.accountOwnerEmail})` : decision.segment ?? "Fallback"}`,
            `• *Booking shown:* ${decision.showBooking ? "Yes" : "No"}`,
          ].join("\n")
        );
      }
    }

    return {
      isTest,
      status: 303 as const,
      redirectUrl: finalUrl,
      body: {
        decision,
        enrichment,
        wouldRedirectTo: finalUrl,
        meta: {
          durationMs: Math.round(durationMs),
          ipCountry,
          mode: resolveInboundMode(),
          backgroundDispatch,
        },
      },
    };
  }

  /**
   * GET /r — Drop-in redirect endpoint for Tally, Typeform, Webflow, or HubSpot forms.
   * Append `?is_test=1` to inspect the full decision as JSON without redirecting.
   */
  app.get("/r", async (c) => {
    const fields = Object.fromEntries(new URL(c.req.url).searchParams.entries());
    const ipCountry = c.req.header("x-vercel-ip-country") ?? null;
    const outcome = await handleInboundSubmission(fields, ipCountry);
    if (outcome.isTest) return c.json(outcome.body);
    return c.redirect(outcome.redirectUrl, outcome.status);
  });

  /**
   * POST /submit — Handler for the built-in HTML form at `/`.
   */
  app.post("/submit", async (c) => {
    const raw = await c.req.parseBody();
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") fields[k] = v;
    }
    const ipCountry = c.req.header("x-vercel-ip-country") ?? null;
    const outcome = await handleInboundSubmission(fields, ipCountry);
    if (outcome.isTest) return c.json(outcome.body);
    return c.redirect(outcome.redirectUrl, outcome.status);
  });

  /**
   * POST /api/webhooks/cal — HMAC-verified Cal.com booking webhook ingress.
   */
  app.post("/api/webhooks/cal", async (c) => {
    const rawBody = await c.req.text();
    let secrets: string[];
    try {
      secrets = getCalSigningSecrets();
    } catch (err) {
      return c.json({ error: (err as Error).message }, 503);
    }

    if (secrets.length === 0) {
      return c.json({ error: "Cal webhook secret not configured" }, 503);
    }

    const sig = c.req.header("x-cal-signature-256");
    if (!secrets.some((s) => isValidCalSignature(rawBody, sig, s))) {
      return c.json({ error: "invalid_signature" }, 401);
    }

    let payload: CalWebhookPayload;
    try {
      payload = JSON.parse(rawBody) as CalWebhookPayload;
    } catch {
      return c.json({ error: "invalid_json" }, 400);
    }

    let booking;
    try {
      booking = normalizeCalWebhook(payload);
    } catch (err) {
      return c.json({ error: (err as Error).message }, 422);
    }

    if (!booking) {
      return c.json({ accepted: false, reason: "event_ignored" }, 202);
    }

    const mode = resolveInboundMode();
    const dispatch = await deps.dispatchTask(
      "process-cal-booking",
      { mode, booking },
      `cal:${booking.event}:${booking.bookingUid}`
    );

    return c.json(
      { accepted: true, mode, bookingUid: booking.bookingUid, dispatch },
      202
    );
  });

  return app;
}

export const app = createInboundApp();
