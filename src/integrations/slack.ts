import type { FetchLike } from "./enrichment";
import { resolveInboundMode } from "./trigger";

export interface PostSlackOptions {
  /**
   * Set true when posting to shadow Slack channels (`SLACK_SHADOW_*`).
   * Allows shadow testing in non-production environments (when `INBOUND_MODE=shadow`)
   * without setting `ENVIRONMENT=production` (which would also unlock CRM writes).
   */
  shadow?: boolean;
  fetchFn?: FetchLike;
}

export async function postSlackMessage(
  channelId: string | undefined,
  text: string,
  options: PostSlackOptions = {}
): Promise<"sent" | "skipped"> {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token || !channelId) return "skipped";

  const isProd = process.env.ENVIRONMENT === "production";
  const allowShadow =
    options.shadow === true && resolveInboundMode() === "shadow";

  if (!isProd && !allowShadow) {
    console.log(
      `[slack:skip] channel=${channelId} ENVIRONMENT=${process.env.ENVIRONMENT ?? "unset"}\n${text}`
    );
    return "skipped";
  }

  const fetchFn = options.fetchFn ?? fetch;
  const res = await fetchFn("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ channel: channelId, text, mrkdwn: true }),
  });

  if (!res.ok) {
    throw new Error(`Slack chat.postMessage HTTP ${res.status}: ${await res.text()}`);
  }

  const body = (await res.json()) as { ok?: boolean; error?: string };
  if (body.ok !== true) {
    throw new Error(`Slack chat.postMessage error: ${body.error ?? "unknown"}`);
  }

  return "sent";
}
