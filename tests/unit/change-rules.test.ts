import { describe, it, expect } from "vitest";
import { CHANGE_NOTICE_HOURS, CLIENT_CHANGE_LIMIT, clientChangeWindow } from "@/lib/change-rules";
import { formatCairoWhen } from "@/lib/schedule-dates";

const NOW = new Date("2026-10-24T12:00:00Z");
const at = (hours: number) => new Date(NOW.getTime() + hours * 3_600_000);

describe("clientChangeWindow", () => {
  it("states the rules the database enforces", () => {
    expect(CLIENT_CHANGE_LIMIT).toBe(3);
    expect(CHANGE_NOTICE_HOURS).toBe(24);
  });
  it("is open with more than 24h to go", () => {
    expect(clientChangeWindow(at(24.01), NOW)).toEqual({ ok: true });
    expect(clientChangeWindow(at(24), NOW)).toEqual({ ok: true }); // exactly 24h is still allowed
    expect(clientChangeWindow(at(100), NOW)).toEqual({ ok: true });
  });
  it("is closed inside 24h", () => {
    expect(clientChangeWindow(at(23.99), NOW)).toEqual({ ok: false, reason: "too_late" });
    expect(clientChangeWindow(at(1), NOW)).toEqual({ ok: false, reason: "too_late" });
  });
  it("is closed once it started", () => {
    expect(clientChangeWindow(at(0), NOW)).toEqual({ ok: false, reason: "started" });
    expect(clientChangeWindow(at(-5), NOW)).toEqual({ ok: false, reason: "started" });
  });
  it("accepts ISO strings", () => {
    expect(clientChangeWindow(at(30).toISOString(), NOW)).toEqual({ ok: true });
  });
});

describe("formatCairoWhen", () => {
  it("reads in Cairo time, summer (UTC+3) and winter (UTC+2)", () => {
    expect(formatCairoWhen("2026-07-01T12:00:00Z", false)).toContain("3:00");
    expect(formatCairoWhen("2026-01-15T12:00:00Z", false)).toContain("2:00");
  });
  it("is empty for nothing or nonsense", () => {
    expect(formatCairoWhen(null, true)).toBe("");
    expect(formatCairoWhen("nope", true)).toBe("");
  });
});
