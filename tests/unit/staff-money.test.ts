import { describe, it, expect } from "vitest";
import { stripMoney } from "@/lib/admin-guard";
import { cleanTerm } from "@/lib/chat/knowledge";

describe("stripMoney", () => {
  it("removes every money field at any depth, keeps the rest", () => {
    const out: any = stripMoney([
      { id: 1, price: 500, payment: { amount: 5 }, bookings: [{ id: 2, payments: [{ amount: 1 }], proof_url: "x", status: "ok" }] },
    ]);
    expect(JSON.stringify(out)).not.toMatch(/price|payment|amount|proof_url/);
    expect(out[0].bookings[0]).toEqual({ id: 2, status: "ok" });
  });
});

describe("cleanTerm", () => {
  it("drops characters that could alter a PostgREST filter", () => {
    expect(cleanTerm("x),name_en.ilike.%a%")).not.toMatch(/[(),%]/);
    expect(cleanTerm("منحة ألمانيا")).toBe("منحة ألمانيا");
  });
});
