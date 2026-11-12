import { describe, it, expect, beforeAll } from "vitest";
import { createWorld, inDays, inHours, World } from "../helpers/db";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});

const status = (u: string, wk: string) => w.fn<any>(`continuation_status($1,$2)`, [u, wk]);
const book = (u: string, s: string, wk: string) => w.fn<any>(`book_continuation($1,$2,$3)`, [u, s, wk]);
const cancel = (b: string, u: string) => w.fn<string>(`client_cancel_booking($1,$2)`, [b, u]);

/** A client who paid for the whole workshop (session 1 booked and confirmed). */
async function paidClient(sessions = 4) {
  const wk = await w.workshop(sessions);
  const user = await w.user();
  const first = await w.slot(inDays(3), [["group", wk]]);
  const parent = await w.booking(user, first, { type: "group", workshop: wk });
  const open = (days: number) => w.slot(inDays(days), [["group", wk]]);
  return { wk, user, first, parent, open };
}

describe("the counter", () => {
  it("a client with no workshop booking is not eligible", async () => {
    const wk = await w.workshop();
    const s = await status(await w.user(), wk);
    expect(s).toMatchObject({ eligible: false, used: 0, bundle_complete: false, awaiting_approval: false, total: 4 });
  });

  it("after paying, shows 1 of 4 and that session 2 is next", async () => {
    const c = await paidClient();
    const s = await status(c.user, c.wk);
    expect(s).toMatchObject({ eligible: true, used: 1, total: 4, next_number: 2, parent_id: c.parent });
    expect(s.sessions).toHaveLength(1);
    expect(s.sessions[0]).toMatchObject({ number: 1, is_parent: true, booking_id: c.parent });
  });

  it("counts up with every continuation and lists them in time order", async () => {
    const c = await paidClient();
    await book(c.user, await c.open(6), c.wk);
    const s = await status(c.user, c.wk);
    expect(s).toMatchObject({ used: 2, next_number: 3 });
    expect(s.sessions.map((x: any) => x.number)).toEqual([1, 2]);
  });

  it("numbers sessions by when they happen, not by when they were booked", async () => {
    const c = await paidClient();
    const late = await book(c.user, await c.open(20), c.wk);
    const early = await book(c.user, await c.open(1), c.wk);
    expect(early.number).toBe(1); // it is now the earliest session
    const s = await status(c.user, c.wk);
    expect(s.sessions.map((x: any) => x.booking_id)).toEqual([early.booking_id, c.parent, late.booking_id]);
  });

  it("a workshop with a single session never offers continuations", async () => {
    const c = await paidClient(1);
    expect(await status(c.user, c.wk)).toMatchObject({ eligible: false, total: 1 });
    expect((await book(c.user, await c.open(6), c.wk)).code).toBe("not_eligible");
  });

  it("someone else's bundle gives me nothing", async () => {
    const c = await paidClient();
    const other = await w.user();
    expect(await status(other, c.wk)).toMatchObject({ eligible: false });
    expect((await book(other, await c.open(6), c.wk)).code).toBe("not_eligible");
  });

  it("a different workshop's bundle does not count", async () => {
    const c = await paidClient();
    const wk2 = await w.workshop();
    expect(await status(c.user, wk2)).toMatchObject({ eligible: false });
  });
});

describe("booking the free sessions", () => {
  it("confirms at once, with no payment row, and takes the slot", async () => {
    const c = await paidClient();
    const slot = await c.open(6);
    const r = await book(c.user, slot, c.wk);
    expect(r).toMatchObject({ code: "ok", number: 2, total: 4 });
    const b = await w.one<any>(`select status, is_continuation, parent_booking_id, offering_type, slot_reserved_at from bookings where id=$1`, [r.booking_id]);
    expect(b).toMatchObject({ status: "confirmed", is_continuation: true, parent_booking_id: c.parent, offering_type: "group" });
    expect(b.slot_reserved_at).not.toBeNull();
    expect((await w.q(`select 1 from payments where booking_id=$1`, [r.booking_id]))).toHaveLength(0);
    expect((await w.slotRow(slot)).booked_count).toBe(1);
    await w.assertConsistent();
  });

  it("gives sessions 2, 3 and 4, then stops: the workshop is complete", async () => {
    const c = await paidClient();
    const numbers: number[] = [];
    for (const d of [6, 9, 12]) numbers.push((await book(c.user, await c.open(d), c.wk)).number);
    expect(numbers).toEqual([2, 3, 4]);
    const done = await status(c.user, c.wk);
    expect(done).toMatchObject({ eligible: false, bundle_complete: true, used: 4, total: 4 });
    expect(done.sessions).toHaveLength(4);
    expect((await book(c.user, await c.open(15), c.wk)).code).toBe("not_eligible");
    await w.assertConsistent();
  });

  it("a session cancelled gives its credit back", async () => {
    const c = await paidClient(2);
    const r = await book(c.user, await c.open(6), c.wk);
    expect((await status(c.user, c.wk)).bundle_complete).toBe(true);
    expect(await cancel(r.booking_id, c.user)).toBe("ok");
    const s = await status(c.user, c.wk);
    expect(s).toMatchObject({ eligible: true, used: 1, next_number: 2 });
    expect((await book(c.user, await c.open(8), c.wk)).code).toBe("ok");
  });

  it("is refused on a slot that is not offered for this workshop's bundle", async () => {
    const c = await paidClient();
    const wrongWorkshop = await w.slot(inDays(6), [["group", await w.workshop()]]);
    const oneOnOne = await w.slot(inDays(6), [["individual", c.wk]]);
    const career = await w.slot(inDays(6), [["career", null]]);
    for (const s of [wrongWorkshop, oneOnOne, career]) expect((await book(c.user, s, c.wk)).code).toBe("not_offered");
    expect((await status(c.user, c.wk)).used).toBe(1);
  });

  it("is refused on past, closed, blocked or missing slots", async () => {
    const c = await paidClient();
    const offered = [["group", c.wk]] as Array<[string, string]>;
    const past = await w.slot(inHours(-5), offered);
    const closed = await w.slot(inDays(6), offered, { admin_marked_status: "unavailable" });
    const blocked = await w.slot(inDays(6), offered, { is_day_block: true });
    for (const s of [past, closed, blocked, "00000000-0000-0000-0000-000000000000"]) {
      expect((await book(c.user, s, c.wk)).code).toBe("unavailable");
    }
    expect((await status(c.user, c.wk)).used).toBe(1);
  });

  it("is refused on a slot someone else holds, and spends no credit", async () => {
    const c = await paidClient();
    const slot = await c.open(6);
    await w.booking(await w.user(), slot, { type: "group", workshop: c.wk });
    const r = await book(c.user, slot, c.wk);
    expect(["slot_taken", "unavailable"]).toContain(r.code);
    expect((await status(c.user, c.wk)).used).toBe(1);
    expect((await w.q(`select 1 from bookings where user_id=$1 and is_continuation`, [c.user]))).toHaveLength(0);
    await w.assertConsistent();
  });

  it("two clients cannot both take the same free slot", async () => {
    const a = await paidClient();
    const wk = a.wk;
    const u2 = await w.user();
    await w.booking(u2, await w.slot(inDays(4), [["group", wk]]), { type: "group", workshop: wk });
    const shared = await w.slot(inDays(9), [["group", wk]]);
    const out = await Promise.all([book(a.user, shared, wk), book(u2, shared, wk)]);
    expect(out.filter((r) => r.code === "ok")).toHaveLength(1);
    expect((await w.slotRow(shared)).booked_count).toBe(1);
    await w.assertConsistent();
  });

  it("firing more bookings at once than there are sessions left books exactly the remainder", async () => {
    const c = await paidClient(3); // session 1 paid, two left
    const slots = await Promise.all([6, 8, 10, 12].map((d) => c.open(d)));
    const out = await Promise.all(slots.map((s) => book(c.user, s, c.wk)));
    expect(out.filter((r) => r.code === "ok")).toHaveLength(2);
    expect(out.filter((r) => r.code === "not_eligible")).toHaveLength(2);
    expect((await status(c.user, c.wk)).used).toBe(3);
    await w.assertConsistent();
  });
});

describe("a bundle that is not confirmed yet", () => {
  it("while the receipt is under review, says so and books nothing", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    await w.booking(u, await w.slot(inDays(3), [["group", wk]]), { type: "group", workshop: wk, status: "pending" });
    const s = await status(u, wk);
    expect(s).toMatchObject({ eligible: false, awaiting_approval: true });
    expect((await book(u, await w.slot(inDays(6), [["group", wk]]), wk)).code).toBe("not_eligible");
  });

  it("an unpaid checkout in progress does not count as awaiting approval", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    await w.q(`insert into bookings(user_id,slot_id,workshop_id,offering_type,status) values($1,$2,$3,'group','pending')`,
      [u, await w.slot(inDays(3), [["group", wk]]), wk]);
    expect(await status(u, wk)).toMatchObject({ eligible: false, awaiting_approval: false });
  });

  it("a bundle the coach cancelled gives no further sessions", async () => {
    const c = await paidClient();
    const admin = await w.user("admin");
    await w.fn(`mentor_cancel_booking($1,$2)`, [c.parent, admin]);
    expect(await status(c.user, c.wk)).toMatchObject({ eligible: false });
    expect((await book(c.user, await c.open(6), c.wk)).code).toBe("not_eligible");
  });
});

describe("more than one bundle", () => {
  it("uses the next bundle once the first is fully booked", async () => {
    const wk = await w.workshop(2);
    const u = await w.user();
    const p1 = await w.booking(u, await w.slot(inDays(2), [["group", wk]]), { type: "group", workshop: wk });
    await book(u, await w.slot(inDays(4), [["group", wk]]), wk);
    expect((await status(u, wk)).bundle_complete).toBe(true);
    const p2 = await w.booking(u, await w.slot(inDays(5), [["group", wk]]), { type: "group", workshop: wk });
    const s = await status(u, wk);
    expect(s).toMatchObject({ eligible: true, parent_id: p2, used: 1 });
    expect(p1).not.toBe(p2);
  });
});

describe("continuation sessions can be moved like any other", () => {
  it("within the 24h rule and onto an offered slot", async () => {
    const c = await paidClient();
    const r = await book(c.user, await c.open(6), c.wk);
    const target = await c.open(8);
    expect(await w.fn(`reschedule_booking($1,$2,$3,false)`, [r.booking_id, target, c.user])).toBe("ok");
    expect((await status(c.user, c.wk)).used).toBe(2);
    const wrong = await w.slot(inDays(8), [["individual", c.wk]]);
    expect(await w.fn(`reschedule_booking($1,$2,$3,false)`, [r.booking_id, wrong, c.user])).toBe("not_offered");
  });
});

describe("group sessions are private now", () => {
  it("a second client cannot book a group slot that is already taken", async () => {
    const wk = await w.workshop();
    const slot = await w.slot(inDays(3), [["group", wk]]);
    await w.booking(await w.user(), slot, { type: "group", workshop: wk });
    const second = await w.q<any>(
      `insert into bookings(user_id,slot_id,workshop_id,offering_type,status,offering_capacity) values($1,$2,$3,'group','pending',1) returning id`,
      [await w.user(), slot, wk]);
    expect(await w.fn(`reserve_slot_for_booking($1, 30)`, [second[0].id])).not.toBe("reserved");
    await w.assertConsistent();
  });
});

describe("the receipt guard still protects paid bookings", () => {
  it("a normal booking cannot be confirmed without a paid receipt", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const b = (await w.one<any>(
      `insert into bookings(user_id,slot_id,workshop_id,offering_type,status) values($1,$2,$3,'group','pending') returning id`,
      [u, await w.slot(inDays(3), [["group", wk]]), wk])).id;
    await expect(w.q(`update bookings set status='confirmed' where id=$1`, [b])).rejects.toThrow(/receipt/i);
  });

  it("a continuation cannot be confirmed unless its parent is confirmed", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const parent = (await w.one<any>(
      `insert into bookings(user_id,workshop_id,offering_type,status) values($1,$2,'group','pending') returning id`, [u, wk])).id;
    const cont = (await w.one<any>(
      `insert into bookings(user_id,workshop_id,offering_type,status,is_continuation,parent_booking_id) values($1,$2,'group','pending',true,$3) returning id`,
      [u, wk, parent])).id;
    await expect(w.q(`update bookings set status='confirmed' where id=$1`, [cont])).rejects.toThrow(/parent/i);
  });

  it("flagging a booking as a continuation without a parent does not bypass payment", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const fake = (await w.one<any>(
      `insert into bookings(user_id,workshop_id,offering_type,status,is_continuation) values($1,$2,'group','pending',true) returning id`, [u, wk])).id;
    await expect(w.q(`update bookings set status='confirmed' where id=$1`, [fake])).rejects.toThrow(/parent/i);
  });
});
