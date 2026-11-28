import { describe, expect, it } from "vitest";
import { limitInWords } from "../src/runtime/errors.js";

describe("a used-up limit in Claude's words", () => {
  const now = new Date("2026-11-26T10:10:18Z"); // 15:40 in Kolkata

  it("reads the limit and the next reset time in the zone it names", () => {
    const r = limitInWords("Internal error: You've hit your session limit · resets 5:10pm (Asia/Calcutta)", now);
    expect(r?.resetsAt?.toISOString()).toBe("2026-11-26T11:40:00.000Z");
  });

  it("rolls a reset time already passed today over to tomorrow", () => {
    expect(limitInWords("You've hit your weekly limit · resets 9am (Asia/Calcutta)", now)?.resetsAt?.toISOString()).toBe("2026-11-27T03:30:00.000Z");
  });

  it("knows a limit without a reset time, and nothing else", () => {
    expect(limitInWords("You've hit your limit", now)).toEqual({ resetsAt: null });
    expect(limitInWords("Rate limited, try again", now)).toBeNull();
    expect(limitInWords("Overloaded", now)).toBeNull();
  });
});
