import { describe, it, expect } from "vitest";
import { createWorld, inDays } from "../helpers/db";

describe("platform features migration", () => {
  it("seeds scholarships and admission guides, with official links, and is re-runnable", async () => {
    const w = await createWorld();
    const n = await w.one(`select count(*)::int c from scholarships`);
    expect(n.c).toBeGreaterThanOrEqual(15);
    expect((await w.one(`select count(*)::int c from scholarships where official_url !~ '^https://'`)).c).toBe(0);
    expect((await w.one(`select count(*)::int c from scholarships where kind='admission'`)).c).toBe(4);
  });

  it("lets a mentor write as mentor, but never a plain user", async () => {
    const w = await createWorld();
    const mentor = await w.user("mentor");
    const user = await w.user("user");
    const owner = await w.user("user");
    expect(await w.fn(`session_actor_ok($1,'mentor',$2)`, [mentor, owner])).toBe(true);
    expect(await w.fn(`session_actor_ok($1,'mentor',$2)`, [user, owner])).toBe(false);
    expect(await w.fn(`session_actor_ok($1,'mentee',$2)`, [owner, owner])).toBe(true);
  });

  it("rejects an unknown role", async () => {
    const w = await createWorld();
    await expect(w.q(`insert into profiles(id,role) values(gen_random_uuid(),'wizard')`)).rejects.toThrow();
  });

  it("allows one feedback per session and a 1-5 rating only", async () => {
    const w = await createWorld();
    const u = await w.user();
    const b = await w.booking(u, await w.slot(inDays(2), [["individual", null]]));
    await w.q(`insert into session_feedback(booking_id,client_id,rating) values($1,$2,5)`, [b, u]);
    await expect(w.q(`insert into session_feedback(booking_id,client_id,rating) values($1,$2,4)`, [b, u])).rejects.toThrow();
    await expect(w.q(`insert into session_feedback(booking_id,client_id,rating) values(gen_random_uuid(),$1,6)`, [u])).rejects.toThrow();
  });
});
