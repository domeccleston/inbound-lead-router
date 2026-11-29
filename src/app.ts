import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context } from "hono";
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
import {
  EMPTY_ENRICHMENT,
  enrichCompanyRealtime,
} from "./integrations/enrichment";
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
  syncBudgetMs?: number;
}

const DEFAULT_SYNC_BUDGET_MS = 2_500;

const DEFAULT_DEPS: RouterDeps = {
  enrichCompany: enrichCompanyRealtime,
  lookupAccountOwner: lookupCompanyAccountOwner,
  dispatchTask: dispatchBackgroundTask,
  postSlack: postSlackMessage,
};

function getSyncBudgetMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return override;
  }
  const envVal = Number(process.env.SYNC_ENRICHMENT_BUDGET_MS);
  return Number.isFinite(envVal) && envVal > 0 ? envVal : DEFAULT_SYNC_BUDGET_MS;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallback: T
): Promise<{ value: T; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise
        .then((value) => ({ value, timedOut: false }))
        .catch(() => ({ value: fallback, timedOut: false })),
      new Promise<{ value: T; timedOut: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ value: fallback, timedOut: true }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * In non-production environments, `?is_test=1` and the `/` demo UI are open for
 * frictionless local development. In `ENVIRONMENT=production`, both require a
 * matching `ROUTER_TEST_TOKEN` via `x-router-test-token` header or `test_token`
 * query param (and are disabled completely if `ROUTER_TEST_TOKEN` is unset).
 */
function isTestAccessAllowed(c: Context, queryTestToken?: string): boolean {
  if (process.env.ENVIRONMENT !== "production") return true;
  const expected = process.env.ROUTER_TEST_TOKEN?.trim();
  if (!expected) return false;

  const provided =
    c.req.header("x-router-test-token")?.trim() ||
    queryTestToken?.trim() ||
    new URL(c.req.url).searchParams.get("test_token")?.trim();

  if (!provided) return false;
  return constantTimeEquals(expected, provided);
}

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

  app.get("/", (c) => {
    if (!isTestAccessAllowed(c)) {
      return c.text("Not found", 404);
    }
    return c.html(readPublicFile("index.html"));
  });

  app.get("/thanks.html", (c) => c.html(readPublicFile("thanks.html")));

  async function handleInboundSubmission(
    fields: Record<string, string>,
    ipCountry: string | null,
    testAccessAllowed: boolean
  ) {
    const startTime = performance.now();
    const fallbackBase =
      process.env.FALLBACK_SUCCESS_URL || "/thanks.html";

    const isTest = fields.is_test === "1" || fields.is_test === "true";
    if (isTest && !testAccessAllowed) {
      return {
        isTest: true,
        status: 403 as const,
        redirectUrl: fallbackBase,
        body: { error: "test_mode_forbidden" },
      };
    }

    const email = (fields.email ?? "").trim();
    const leadUuid = deterministicLeadUuid("form", fields.id ?? fields.submission_id);

    const forwardParams = new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) {
      if (v && k !== "is_test" && k !== "test_token") forwardParams.set(k, v);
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

    const budgetMs = getSyncBudgetMs(deps.syncBudgetMs);
    let timedOut = false;

    let enrichment: CompanyEnrichment = { ...EMPTY_ENRICHMENT };
    let accountOwner: AccountOwner | null = null;

    if (!skipEnrichment) {
      const [enrichRes, ownerRes] = await Promise.all([
        withTimeout(deps.enrichCompany(domain), budgetMs, { ...EMPTY_ENRICHMENT }),
        withTimeout(deps.lookupAccountOwner(domain), budgetMs, null),
      ]);
      enrichment = enrichRes.value;
      accountOwner = ownerRes.value;
      timedOut = enrichRes.timedOut || ownerRes.timedOut;
    }

    // If enrichment resolved a canonical domain different from email domain, check owner there too
    // within whatever sync budget remains.
    let resolvedOwner = accountOwner;
    if (!resolvedOwner && enrichment.canonicalDomain) {
      const remainingMs = Math.max(200, budgetMs - (performance.now() - startTime));
      const canonicalOwnerRes = await withTimeout(
        deps.lookupAccountOwner(enrichment.canonicalDomain),
        remainingMs,
        null
      );
      resolvedOwner = canonicalOwnerRes.value;
      if (canonicalOwnerRes.timedOut) timedOut = true;
    }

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
    logRoutingDecision(decision, { durationMs, isTest, timedOut });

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

      // If Trigger.dev isn't configured, post a concise inline Slack alert (never block redirect).
      if (!backgroundDispatch.queued) {
        try {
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
        } catch (err) {
          console.error("[slack] inline lead alert failed:", err);
        }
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
          timedOut,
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
    const outcome = await handleInboundSubmission(
      fields,
      ipCountry,
      isTestAccessAllowed(c, fields.test_token)
    );
    if (outcome.status === 403) {
      return c.json(outcome.body, 403);
    }
    if (outcome.isTest) {
      return c.json(outcome.body);
    }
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
    const outcome = await handleInboundSubmission(
      fields,
      ipCountry,
      isTestAccessAllowed(c, fields.test_token)
    );
    if (outcome.status === 403) {
      return c.json(outcome.body, 403);
    }
    if (outcome.isTest) {
      return c.json(outcome.body);
    }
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

    if (!dispatch.queued) {
      return c.json(
        {
          error: "Background task runner not configured or unavailable",
          bookingUid: booking.bookingUid,
          dispatch,
        },
        503
      );
    }

    return c.json(
      { accepted: true, mode, bookingUid: booking.bookingUid, dispatch },
      202
    );
  });

  return app;
}

export const app = createInboundApp();
