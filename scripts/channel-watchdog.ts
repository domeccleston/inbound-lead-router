/**
 * Independent, zero-infra inbound delivery watchdog.
 *
 * Why this exists: a workflow runner reporting zero failed runs does NOT prove
 * leads or bookings are arriving (broken forms, expired webhook secrets, or
 * upstream drops fail silently). This script runs independently in GitHub
 * Actions, checks recent production Slack notifications during business hours,
 * escalates silence exponentially, and posts an automatic recovery notice.
 *
 * Usage:
 *   bun scripts/channel-watchdog.ts             # dry-run (reads Slack, prints actions)
 *   bun scripts/channel-watchdog.ts --apply     # posts alerts and updates state file
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface WatchdogChannel {
  kind: "leads" | "meetings";
  channelId: string;
  /** Alert after this many business-hours active minutes without a notification. */
  maxActiveMinutes: number;
  /** Lookback window (hours) when scanning Slack history. */
  lookbackHours: number;
}

export interface SlackMessage {
  text?: string;
  blocks?: unknown;
  ts?: string;
  thread_ts?: string;
  subtype?: string;
}

export interface ChannelState {
  alertGap?: number;
}

export type WatchdogState = Record<string, ChannelState>;

const TEST_NOISE_RE =
  /\b(backfill|canary)\b|\[(test|staging|shadow)\]|\(shadow\)|\btest (submission|booking|notification)\b/i;

const CANCELLED_RE = /\b(cancelled|canceled)\b/i;

/**
 * Counts weekday business-hour minutes between `startMs` and `endMs` in `timeZone`
 * so nights and weekends never trigger false silence alarms.
 */
export function activeBusinessMinutes(
  startMs: number,
  endMs: number,
  options: { timeZone?: string; startHour?: number; endHour?: number } = {}
): number {
  const timeZone = options.timeZone ?? process.env.WATCHDOG_TIMEZONE ?? "America/New_York";
  const startHour = options.startHour ?? 8;
  const endHour = options.endHour ?? 22;

  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    hourCycle: "h23",
  });

  let minutes = 0;
  for (let t = startMs; t < endMs; t += 60_000) {
    const parts = fmt.formatToParts(t);
    const day = parts.find((p) => p.type === "weekday")?.value;
    const hour = Number(parts.find((p) => p.type === "hour")?.value);
    if (day !== "Sat" && day !== "Sun" && hour >= startHour && hour < endHour) {
      minutes += Math.min(60_000, endMs - t) / 60_000;
    }
  }
  return minutes;
}

/**
 * Identifies genuine production lead/meeting notifications and filters out
 * thread replies, shadow runs, backfills, and test messages.
 */
export function isProductionNotification(
  message: SlackMessage,
  kind: "leads" | "meetings"
): boolean {
  if (message.thread_ts && message.thread_ts !== message.ts) return false;
  if (message.subtype && message.subtype !== "bot_message") return false;
  const haystack = `${message.text ?? ""} ${JSON.stringify(message.blocks ?? [])}`;
  if (TEST_NOISE_RE.test(haystack)) return false;

  if (kind === "meetings") {
    if (CANCELLED_RE.test(haystack)) return false;
    return /meeting (created|booked|rescheduled)/i.test(haystack);
  }
  return /new inbound lead|missed booking link|inbound lead/i.test(haystack);
}

/**
 * State machine transition:
 * - Emits `"silence"` when stale for the first time, then again only when the
 *   silence gap doubles (exponential backoff).
 * - Emits `"recovery"` once a fresh notification arrives after an alert.
 */
export function evaluateTransition(
  state: ChannelState,
  stale: boolean,
  gapMinutes: number
): "silence" | "recovery" | undefined {
  if (stale && (state.alertGap === undefined || gapMinutes >= state.alertGap * 2)) {
    return "silence";
  }
  if (!stale && state.alertGap !== undefined) {
    return "recovery";
  }
  return undefined;
}

function getBotToken(): string {
  const token = process.env.WATCHDOG_SLACK_BOT_TOKEN ?? process.env.SLACK_BOT_TOKEN;
  if (!token) throw new Error("Missing WATCHDOG_SLACK_BOT_TOKEN (or SLACK_BOT_TOKEN)");
  if (!token.startsWith("xoxb-")) {
    throw new Error("Watchdog requires a Slack bot token (xoxb-*), never a user token");
  }
  return token;
}

async function slackApi(
  method: string,
  payload: Record<string, string>
): Promise<{ ok: boolean; error?: string; messages?: SlackMessage[] }> {
  const isGet = method === "conversations.history";
  const url = isGet
    ? `https://slack.com/api/${method}?${new URLSearchParams(payload)}`
    : `https://slack.com/api/${method}`;

  const res = await fetch(url, {
    method: isGet ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${getBotToken()}`,
      ...(isGet ? {} : { "Content-Type": "application/json" }),
    },
    ...(isGet ? {} : { body: JSON.stringify(payload) }),
  });

  if (!res.ok) throw new Error(`Slack ${method} HTTP ${res.status}`);
  const body = (await res.json()) as {
    ok: boolean;
    error?: string;
    messages?: SlackMessage[];
  };
  if (!body.ok) throw new Error(`Slack ${method} error: ${body.error ?? "unknown"}`);
  return body;
}

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const alertChannel = process.env.WATCHDOG_ALERT_CHANNEL_ID;
  const statePath = process.env.WATCHDOG_STATE_PATH ?? ".watchdog/state.json";

  const channels: WatchdogChannel[] = [];
  if (process.env.SLACK_LEADS_CHANNEL_ID) {
    channels.push({
      kind: "leads",
      channelId: process.env.SLACK_LEADS_CHANNEL_ID,
      maxActiveMinutes: Number(process.env.WATCHDOG_LEADS_MAX_MINUTES ?? 240),
      lookbackHours: 48,
    });
  }
  if (process.env.SLACK_MEETINGS_CHANNEL_ID) {
    channels.push({
      kind: "meetings",
      channelId: process.env.SLACK_MEETINGS_CHANNEL_ID,
      maxActiveMinutes: Number(process.env.WATCHDOG_MEETINGS_MAX_MINUTES ?? 360),
      lookbackHours: 48,
    });
  }

  if (channels.length === 0) {
    console.log("No SLACK_LEADS_CHANNEL_ID or SLACK_MEETINGS_CHANNEL_ID configured; exiting.");
    return;
  }

  const state: WatchdogState = existsSync(statePath)
    ? (JSON.parse(readFileSync(statePath, "utf8")) as WatchdogState)
    : {};

  const now = Date.now();
  for (const ch of channels) {
    const oldestSec = Math.floor((now - ch.lookbackHours * 3_600_000) / 1000);
    const history = await slackApi("conversations.history", {
      channel: ch.channelId,
      oldest: String(oldestSec),
      limit: "200",
    });

    const latest = (history.messages ?? [])
      .filter((m) => isProductionNotification(m, ch.kind))
      .map((m) => Math.round(Number(m.ts ?? 0) * 1000))
      .sort((a, b) => b - a)[0];

    const referenceMs = latest ?? now - ch.lookbackHours * 3_600_000;
    const gap = Math.round(activeBusinessMinutes(referenceMs, now));
    const stale = gap >= ch.maxActiveMinutes;
    const current = state[ch.kind] ?? {};
    const action = evaluateTransition(current, stale, gap);

    console.log(
      `[watchdog] ${ch.kind}: gap=${gap} active min (threshold=${ch.maxActiveMinutes}) stale=${stale} action=${action ?? "none"}`
    );

    if (!action) continue;

    const text =
      action === "silence"
        ? `🚨 *Inbound ${ch.kind} delivery silence*: no production ${ch.kind} notifications in <#${ch.channelId}> for *${gap} active business minutes* (threshold ${ch.maxActiveMinutes}m).`
        : `✅ *Inbound ${ch.kind} delivery recovered*: fresh notifications are flowing in <#${ch.channelId}> again.`;

    if (apply && alertChannel) {
      await slackApi("chat.postMessage", { channel: alertChannel, text });
    } else {
      console.log(`[watchdog:dry-run] ${text}`);
    }

    state[ch.kind] = action === "silence" ? { alertGap: gap } : {};
  }

  if (apply) {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state, null, 2));
  }
}

if (import.meta.main) {
  await main();
}
