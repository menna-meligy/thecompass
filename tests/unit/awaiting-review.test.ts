import { describe, it, expect } from "vitest";
import { isAwaitingReview } from "@/lib/payments/awaiting-review";

describe("isAwaitingReview", () => {
  it("is false for a client who has not paid anything", () => {
    expect(isAwaitingReview({ payment: { status: "pending" } })).toBe(false);
    expect(isAwaitingReview({ payment: null })).toBe(false);
    expect(isAwaitingReview({})).toBe(false);
  });
  it("is true once a receipt is in, however PostgREST shapes the payment", () => {
    expect(isAwaitingReview({ payment: { status: "pending_verification" } })).toBe(true);
    expect(isAwaitingReview({ payment: [{ status: "failed" }, { status: "pending_verification" }] })).toBe(true);
    expect(isAwaitingReview({ payment: { status: "paid" } })).toBe(true);
  });
  it("is true for a permanent slot hold (accepted receipt)", () => {
    expect(isAwaitingReview({ slot_reserved_at: "2026-10-24T10:00:00Z", hold_expires_at: null })).toBe(true);
  });
  it("is false for a provisional 30-minute hold: that client is still paying", () => {
    expect(isAwaitingReview({ slot_reserved_at: "2026-10-24T10:00:00Z", hold_expires_at: "2026-10-24T10:30:00Z", payment: { status: "pending" } })).toBe(false);
  });
});
