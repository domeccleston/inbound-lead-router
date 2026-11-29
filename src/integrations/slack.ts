export async function postSlackMessage(
  channelId: string | undefined,
  text: string
): Promise<"sent" | "skipped"> {
  const token = process.env.SLACK_BOT_TOKEN;
  if (!token || !channelId) return "skipped";

  if (process.env.ENVIRONMENT !== "production") {
    console.log(
      `[slack:skip] channel=${channelId} ENVIRONMENT=${process.env.ENVIRONMENT ?? "unset"}\n${text}`
    );
    return "skipped";
  }

  const res = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ channel: channelId, text, mrkdwn: true }),
  });

  if (!res.ok) {
    console.error(`[slack] HTTP ${res.status}: ${await res.text()}`);
    return "skipped";
  }
  return "sent";
}
