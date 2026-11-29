import { tasks } from "@trigger.dev/sdk/v3";

export type InboundMode = "shadow" | "live";

/**
 * Defaults to `"shadow"` until `INBOUND_MODE=live` is explicitly set.
 * Production CRM/Slack writes are additionally guarded by `ENVIRONMENT=production`.
 */
export function resolveInboundMode(): InboundMode {
  return process.env.INBOUND_MODE === "live" ? "live" : "shadow";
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
