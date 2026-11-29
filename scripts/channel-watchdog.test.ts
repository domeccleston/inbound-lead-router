import { describe, expect, test } from "bun:test";
import {
  activeBusinessMinutes,
  evaluateTransition,
  isProductionNotification,
} from "./channel-watchdog";

describe("channel-watchdog", () => {
  test("counts only weekday business hours and ignores nights/weekends", () => {
    // Saturday 10:00 UTC -> Sunday 18:00 UTC should yield 0 active minutes
    const sat = Date.parse("2026-11-28T10:00:00Z");
    const sun = Date.parse("2026-11-29T18:00:00Z");
    expect(activeBusinessMinutes(sat, sun, { timeZone: "UTC" })).toBe(0);

    // Monday 09:00 UTC -> Monday 11:30 UTC should yield 150 active minutes
    const monStart = Date.parse("2026-11-30T09:00:00Z");
    const monEnd = Date.parse("2026-11-30T11:30:00Z");
    expect(activeBusinessMinutes(monStart, monEnd, { timeZone: "UTC" })).toBe(150);
  });

  test("filters out shadow, test, backfill, and thread-reply messages", () => {
    expect(
      isProductionNotification(
        { text: "✅ *New inbound lead* (live)\n• Company: Stripe", ts: "1" },
        "leads"
      )
    ).toBe(true);

    expect(
      isProductionNotification(
        { text: "✅ *New inbound lead* (shadow)\n• Company: Stripe", ts: "1" },
        "leads"
      )
    ).toBe(false);

    expect(
      isProductionNotification(
        { text: "[test] New inbound lead", ts: "1" },
        "leads"
      )
    ).toBe(false);

    expect(
      isProductionNotification(
        { text: "New inbound lead", ts: "2", thread_ts: "1" },
        "leads"
      )
    ).toBe(false);

    expect(
      isProductionNotification(
        { text: "📅 *Meeting created* (live)", ts: "1" },
        "meetings"
      )
    ).toBe(true);
  });

  test("escalates silence exponentially and emits recovery once traffic resumes", () => {
    expect(evaluateTransition({}, true, 240)).toBe("silence");
    expect(evaluateTransition({ alertGap: 240 }, true, 300)).toBeUndefined();
    expect(evaluateTransition({ alertGap: 240 }, true, 480)).toBe("silence");
    expect(evaluateTransition({ alertGap: 480 }, false, 15)).toBe("recovery");
    expect(evaluateTransition({}, false, 15)).toBeUndefined();
  });
});
