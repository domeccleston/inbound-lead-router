import { timingSafeEqual } from "node:crypto";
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
  buildCalBookingUrl,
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
import { DEMO_HTML } from "./views/index";
import { THANKS_HTML } from "./views/thanks";

export interface RouterDeps {
  enrichCompany: (domain: string, signal?: AbortSignal) => Promise<CompanyEnrichment>;
  lookupAccountOwner: (domain: string, signal?: AbortSignal) => Promise<AccountOwner | null>;
  dispatchTask: typeof dispatchBackgroundTask;
  postSlack: typeof postSlackMessage;
  syncBudgetMs?: number;
  waitUntil?: (promise: Promise<unknown>) => void;
}

const DEFAULT_SYNC_BUDGET_MS = 2_500;

/** Non-PII query params allowed on fallback thank-you redirect URLs. */
const SAFE_FALLBACK_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "ref",
]);

const DEFAULT_DEPS: RouterDeps = {
  enrichCompany: (domain, signal) => enrichCompanyRealtime(domain, { signal }),
  lookupAccountOwner: (domain, signal) =>
    lookupCompanyAccountOwner(domain, fetch, signal),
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

/**
 * Runs an async lookup with an `AbortController` deadline so slow enrichment or
 * CRM retry loops are actively aborted once the sync budget expires.
 */
async function withAbortTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  fallback: T
): Promise<{ value: T; timedOut: boolean }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("sync_budget_exceeded"));
  }, timeoutMs);

  try {
    const value = await Promise.race([
      fn(controller.signal).catch(() => fallback),
      new Promise<T>((resolve) => {
        controller.signal.addEventListener("abort", () => resolve(fallback), {
          once: true,
        });
      }),
    ]);
    return { value, timedOut };
  } finally {
    clearTimeout(timer);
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

function scheduleBackground(
  c: Context,
  promise: Promise<unknown>,
  waitUntilOverride?: (promise: Promise<unknown>) => void
): void {
  const safe = promise.catch((err) => {
    console.error("[inbound] background side effect failed:", err);
  });
  if (waitUntilOverride) {
    waitUntilOverride(safe);
    return;
  }
  try {
    c.executionCtx.waitUntil(safe);
  } catch {
    // Non-edge runtimes (e.g. Bun local server) have no ExecutionContext.
  }
}

export function createInboundApp(overrides: Partial<RouterDeps> = {}) {
  const deps: RouterDeps = { ...DEFAULT_DEPS, ...overrides };
  const app = new Hono();

  app.get("/health", (c) => c.json({ ok: true, mode: resolveInboundMode() }));

  app.get("/", (c) => {
    if (!isTestAccessAllowed(c)) {
      return c.text("Not found", 404);
    }
    return c.html(DEMO_HTML);
  });

  app.get("/thanks.html", (c) => c.html(THANKS_HTML));

  async function handleInboundSubmission(
    c: Context,
    fields: Record<string, string>
  ) {
    const startTime = performance.now();
    const ipCountry = c.req.header("x-vercel-ip-country") ?? null;
    const testAccessAllowed = isTestAccessAllowed(c, fields.test_token);
    const fallbackBase =
      process.env.FALLBACK_SUCCESS_URL || "/thanks.html";

    const isTest = fields.is_test === "1" || fields.is_test === "true";
    if (isTest && !testAccessAllowed) {
      return c.json({ error: "test_mode_forbidden" }, 403);
    }

    const email = (fields.email ?? "").trim();
    const leadUuid = deterministicLeadUuid("form", fields.id ?? fields.submission_id);

    // Only forward non-PII attribution parameters to the fallback URL.
    const forwardParams = new URLSearchParams();
    for (const [k, v] of Object.entries(fields)) {
      if (v && SAFE_FALLBACK_PARAMS.has(k.toLowerCase())) {
        forwardParams.set(k, v);
      }
    }
    forwardParams.set("lead_uuid", leadUuid);

    const fallbackUrl = appendQueryParams(fallbackBase, forwardParams);
    const domain = extractDomainFromEmail(email);

    if (!email || !domain) {
      if (isTest) {
        return c.json({ error: "invalid_or_missing_email", wouldRedirectTo: fallbackUrl });
      }
      return c.redirect(fallbackUrl, 303);
    }

    const skipEnrichment =
      isFreeEmailDomain(domain) || isUniversityDomain(domain);

    const budgetMs = getSyncBudgetMs(deps.syncBudgetMs);
    let timedOut = false;

    let enrichment: CompanyEnrichment = { ...EMPTY_ENRICHMENT };
    let accountOwner: AccountOwner | null = null;

    if (!skipEnrichment) {
      const [enrichRes, ownerRes] = await Promise.all([
        withAbortTimeout(
          (signal) => deps.enrichCompany(domain, signal),
          budgetMs,
          { ...EMPTY_ENRICHMENT }
        ),
        withAbortTimeout(
          (signal) => deps.lookupAccountOwner(domain, signal),
          budgetMs,
          null
        ),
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
      const canonicalOwnerRes = await withAbortTimeout(
        (signal) => deps.lookupAccountOwner(enrichment.canonicalDomain!, signal),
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

    const finalUrl = decision.showBooking
      ? buildCalBookingUrl(decision.bookingUrl, {
          firstName: fields.first_name,
          lastName: fields.last_name,
          email,
          leadUuid,
        })
      : fallbackUrl;

    const durationMs = performance.now() - startTime;
    logRoutingDecision(decision, { durationMs, isTest, timedOut });

    if (isTest) {
      return c.json({
        decision,
        enrichment,
        wouldRedirectTo: finalUrl,
        meta: {
          durationMs: Math.round(durationMs),
          timedOut,
          ipCountry,
          mode: resolveInboundMode(),
        },
      });
    }

    // Dispatch CRM/Slack side effects without blocking the 303 redirect response.
    if (decision.sendToCrm) {
      const sideEffects = (async () => {
        const dispatch = await deps.dispatchTask(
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

        if (!dispatch.queued) {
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
      })();
      scheduleBackground(c, sideEffects, deps.waitUntil);
    }

    return c.redirect(finalUrl, 303);
  }

  /**
   * GET /r — Drop-in redirect endpoint for Tally, Typeform, Webflow, or HubSpot forms.
   * Append `?is_test=1` to inspect the full decision as JSON without redirecting.
   */
  app.get("/r", (c) => {
    const fields = Object.fromEntries(new URL(c.req.url).searchParams.entries());
    return handleInboundSubmission(c, fields);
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
    return handleInboundSubmission(c, fields);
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
