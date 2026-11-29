import { tasks } from "@trigger.dev/sdk/v3";

export type InboundMode = "shadow" | "live";

/**
 * Two-key live gate: both `INBOUND_MODE=live` and `INBOUND_LIVE_ENABLED=true`
 * must be set before background workers write to production CRM/Slack.
 */
export function resolveInboundMode(): InboundMode {
  return process.env.INBOUND_MODE === "live" &&
    process.env.INBOUND_LIVE_ENABLED === "true"
    ? "live"
    : "shadow";
}

export async function dispatchBackgroundTask(
  taskId: string,
  payload: Record<string, unknown>,
  idempotencyKey: string
): Promise<{ queued: boolean; runId: string | null }> {
  if (!process.env.TRIGGER_SECRET_KEY) {
    return { queued: false, runId: null };
  }

  try {
    const handle = await tasks.trigger(taskId, payload, { idempotencyKey });
    return { queued: true, runId: handle.id };
  } catch (err) {
    console.error(`[trigger] failed to dispatch ${taskId}:`, err);
    return { queued: false, runId: null };
  }
}
