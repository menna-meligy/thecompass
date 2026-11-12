import { describe, it, expect } from "vitest";
import { createWorld, inDays } from "../helpers/db";

describe("test harness", () => {
  it("applies every migration and books a slot", async () => {
    const w = await createWorld();
    const u = await w.user();
    const s = await w.slot(inDays(3), [["individual", null]]);
    const b = await w.booking(u, s);
    expect((await w.slotRow(s)).booked_count).toBe(1);
    expect(b).toBeTruthy();
    await w.assertConsistent();
  });
});
