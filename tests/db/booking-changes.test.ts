import { describe, it, expect, beforeAll } from "vitest";
import { createWorld, inDays, inHours, inMinutes, World } from "../helpers/db";

let w: World;
beforeAll(async () => {
  w = await createWorld();
});

const resch = (b: string, s: string, actor: string, mentor = false) =>
  w.fn<string>(`reschedule_booking($1,$2,$3,$4)`, [b, s, actor, mentor]);
const cancel = (b: string, actor: string) => w.fn<string>(`client_cancel_booking($1,$2)`, [b, actor]);
const used = (u: string) => w.fn<number>(`client_changes_used($1)`, [u]);

/** A client with a confirmed 1-on-1 starting `inMins` from now, plus helpers. */
async function scene(inMins = 3 * 24 * 60) {
  const wk = await w.workshop();
  const user = await w.user();
  const slot = await w.slot(inMinutes(inMins), [["individual", wk]]);
  const booking = await w.booking(user, slot, { type: "individual", workshop: wk });
  const open = (mins = 5 * 24 * 60) => w.slot(inMinutes(mins), [["individual", wk]]);
  return { wk, user, slot, booking, open };
}

describe("client edit: the 24-hour rule", () => {
  it("moves a session that is comfortably more than 24h away", async () => {
    const s = await scene();
    const target = await s.open();
    expect(await resch(s.booking, target, s.user)).toBe("ok");
    expect((await w.slotRow(s.slot)).booked_count).toBe(0);
    expect((await w.slotRow(target)).booked_count).toBe(1);
    const b = await w.one(`select slot_id from bookings where id=$1`, [s.booking]);
    expect(b.slot_id).toBe(target);
    await w.assertConsistent();
  });

  it("allows a change with 24h + 10min to go", async () => {
    const s = await scene(24 * 60 + 10);
    expect(await resch(s.booking, await s.open(), s.user)).toBe("ok");
  });

  it("refuses a change with 24h - 10min to go, and changes nothing", async () => {
    const s = await scene(24 * 60 - 10);
    const target = await s.open();
    expect(await resch(s.booking, target, s.user)).toBe("too_late");
    expect((await w.one(`select slot_id from bookings where id=$1`, [s.booking])).slot_id).toBe(s.slot);
    expect((await w.slotRow(s.slot)).booked_count).toBe(1);
    expect(await used(s.user)).toBe(0);
  });

  it("refuses a change an hour before the session", async () => {
    const s = await scene(60);
    expect(await resch(s.booking, await s.open(), s.user)).toBe("too_late");
  });

  it("refuses a session that already started", async () => {
    const s = await scene(-30);
    expect(await resch(s.booking, await s.open(), s.user)).toBe("session_started");
  });

  it("applies the same 24h rule to cancelling", async () => {
    const soon = await scene(5 * 60);
    expect(await cancel(soon.booking, soon.user)).toBe("too_late");
    const later = await scene(24 * 60 + 10);
    expect(await cancel(later.booking, later.user)).toBe("ok");
    const started = await scene(-30);
    expect(await cancel(started.booking, started.user)).toBe("session_started");
  });

  it("a refused change does not use up one of the 3", async () => {
    const s = await scene(60);
    await resch(s.booking, await s.open(), s.user);
    await cancel(s.booking, s.user);
    expect(await used(s.user)).toBe(0);
  });
});

describe("client edit: only onto an open, offered time", () => {
  it("rejects a slot the coach did not open for this offering", async () => {
    const s = await scene();
    const other = await w.slot(inDays(5), [["career", null]]);
    expect(await resch(s.booking, other, s.user)).toBe("not_offered");
    const otherWorkshop = await w.slot(inDays(5), [["individual", await w.workshop()]]);
    expect(await resch(s.booking, otherWorkshop, s.user)).toBe("not_offered");
  });

  it("rejects the same slot", async () => {
    const s = await scene();
    expect(await resch(s.booking, s.slot, s.user)).toBe("same_slot");
  });

  it("rejects past, closed, blocked and unknown slots", async () => {
    const s = await scene();
    const past = await w.slot(inMinutes(-120), [["individual", s.wk]]);
    const closed = await w.slot(inDays(5), [["individual", s.wk]], { admin_marked_status: "unavailable" });
    const blocked = await w.slot(inDays(5), [["individual", s.wk]], { is_day_block: true });
    const draft = await w.slot(inDays(5), [["individual", s.wk]], { status: "draft" });
    for (const t of [past, closed, blocked, draft, "00000000-0000-0000-0000-000000000000"]) {
      expect(await resch(s.booking, t, s.user)).toBe("unavailable");
    }
    expect((await w.slotRow(s.slot)).booked_count).toBe(1);
  });

  it("rejects a slot someone else already holds, leaving the booking where it was", async () => {
    const s = await scene();
    const target = await s.open();
    await w.booking(await w.user(), target, { type: "individual", workshop: s.wk });
    const r = await resch(s.booking, target, s.user);
    expect(["unavailable", "slot_taken"]).toContain(r);
    expect((await w.one(`select slot_id from bookings where id=$1`, [s.booking])).slot_id).toBe(s.slot);
    expect((await w.slotRow(s.slot)).booked_count).toBe(1);
    await w.assertConsistent();
  });

  it("lets the freed slot be booked by someone else straight away", async () => {
    const s = await scene();
    await resch(s.booking, await s.open(), s.user);
    const rival = await w.user();
    const taken = await w.booking(rival, s.slot, { type: "individual", workshop: s.wk });
    expect(taken).toBeTruthy();
    await w.assertConsistent();
  });
});

describe("client edit: ownership and booking state", () => {
  it("another client cannot edit or cancel my booking", async () => {
    const s = await scene();
    const stranger = await w.user();
    expect(await resch(s.booking, await s.open(), stranger)).toBe("forbidden");
    expect(await cancel(s.booking, stranger)).toBe("forbidden");
  });

  it("refuses cancelled, attended and unpaid bookings", async () => {
    const s = await scene();
    await cancel(s.booking, s.user);
    expect(await resch(s.booking, await s.open(), s.user)).toBe("not_editable");
    expect(await cancel(s.booking, s.user)).toBe("not_editable");

    const done = await scene();
    await w.q(`update bookings set status='attended' where id=$1`, [done.booking]);
    expect(await resch(done.booking, await done.open(), done.user)).toBe("not_editable");

    const wk = await w.workshop();
    const u = await w.user();
    const slot = await w.slot(inDays(3), [["individual", wk]]);
    const unpaid = (await w.one(
      `insert into bookings(user_id,slot_id,workshop_id,offering_type,status) values($1,$2,$3,'individual','pending') returning id`,
      [u, slot, wk])).id;
    expect(await resch(unpaid, await w.slot(inDays(5), [["individual", wk]]), u)).toBe("not_editable");
  });

  it("a receipt waiting on the coach (pending, held) can still be moved", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const slot = await w.slot(inDays(3), [["individual", wk]]);
    const b = await w.booking(u, slot, { type: "individual", workshop: wk, status: "pending" });
    expect(await resch(b, await w.slot(inDays(5), [["individual", wk]]), u)).toBe("ok");
  });

  it("a missing booking is reported, not crashed on", async () => {
    const u = await w.user();
    const nil = "00000000-0000-0000-0000-000000000000";
    expect(await resch(nil, nil, u)).toBe("no_booking");
    expect(await cancel(nil, u)).toBe("no_booking");
  });
});

describe("client edit: three changes, edit and cancel together", () => {
  it("allows exactly three edits, then refuses the fourth", async () => {
    const s = await scene();
    for (let i = 0; i < 3; i++) expect(await resch(s.booking, await s.open(6 * 24 * 60 + i * 120), s.user)).toBe("ok");
    expect(await used(s.user)).toBe(3);
    expect(await resch(s.booking, await s.open(9 * 24 * 60), s.user)).toBe("limit_reached");
    expect(await used(s.user)).toBe(3);
  });

  it("counts a cancellation as one of the three", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const mk = async (days: number) => {
      const slot = await w.slot(inDays(days), [["individual", wk]]);
      return w.booking(u, slot, { type: "individual", workshop: wk });
    };
    const a = await mk(3), b = await mk(4), c = await mk(5), d = await mk(6);
    expect(await cancel(a, u)).toBe("ok");
    expect(await cancel(b, u)).toBe("ok");
    expect(await resch(c, await w.slot(inDays(8), [["individual", wk]]), u)).toBe("ok");
    expect(await used(u)).toBe(3);
    expect(await cancel(d, u)).toBe("limit_reached");
    expect(await resch(d, await w.slot(inDays(9), [["individual", wk]]), u)).toBe("limit_reached");
  });

  it("the limit is per client, across all their bookings", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const books: string[] = [];
    for (let i = 0; i < 4; i++) books.push(await w.booking(u, await w.slot(inDays(3 + i), [["individual", wk]]), { type: "individual", workshop: wk }));
    const results: string[] = [];
    for (const b of books) results.push(await resch(b, await w.slot(inDays(10 + books.indexOf(b)), [["individual", wk]]), u));
    expect(results.filter((r) => r === "ok")).toHaveLength(3);
    expect(results[3]).toBe("limit_reached");
  });

  it("firing five changes at once still lets only three through", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const books: string[] = [];
    for (let i = 0; i < 5; i++) books.push(await w.booking(u, await w.slot(inDays(3 + i), [["individual", wk]]), { type: "individual", workshop: wk }));
    const targets: string[] = [];
    for (let i = 0; i < 5; i++) targets.push(await w.slot(inDays(12 + i), [["individual", wk]]));
    const results = await Promise.all(books.map((b, i) => resch(b, targets[i], u)));
    expect(results.filter((r) => r === "ok")).toHaveLength(3);
    expect(results.filter((r) => r === "limit_reached")).toHaveLength(2);
    await w.assertConsistent();
  });

  it("another client's changes do not eat into mine", async () => {
    const a = await scene();
    const b = await scene();
    for (let i = 0; i < 3; i++) await resch(a.booking, await a.open(6 * 24 * 60 + i * 120), a.user);
    expect(await resch(b.booking, await b.open(), b.user)).toBe("ok");
  });
});

describe("races", () => {
  it("two clients moving onto one slot: exactly one wins, nothing is double-held", async () => {
    const wk = await w.workshop();
    const [u1, u2] = [await w.user(), await w.user()];
    const b1 = await w.booking(u1, await w.slot(inDays(3), [["individual", wk]]), { type: "individual", workshop: wk });
    const b2 = await w.booking(u2, await w.slot(inDays(4), [["individual", wk]]), { type: "individual", workshop: wk });
    const target = await w.slot(inDays(6), [["individual", wk]]);
    const out = await Promise.all([resch(b1, target, u1), resch(b2, target, u2)]);
    expect(out.filter((r) => r === "ok")).toHaveLength(1);
    expect((await w.slotRow(target)).booked_count).toBe(1);
    await w.assertConsistent();
  });

  it("the loser keeps their original appointment", async () => {
    const wk = await w.workshop();
    const [u1, u2] = [await w.user(), await w.user()];
    const s1 = await w.slot(inDays(3), [["individual", wk]]);
    const s2 = await w.slot(inDays(4), [["individual", wk]]);
    const b1 = await w.booking(u1, s1, { type: "individual", workshop: wk });
    const b2 = await w.booking(u2, s2, { type: "individual", workshop: wk });
    const target = await w.slot(inDays(6), [["individual", wk]]);
    const out = await Promise.all([resch(b1, target, u1), resch(b2, target, u2)]);
    const loser = out[0] === "ok" ? { b: b2, s: s2 } : { b: b1, s: s1 };
    expect((await w.one(`select slot_id from bookings where id=$1`, [loser.b])).slot_id).toBe(loser.s);
    expect((await w.slotRow(loser.s)).booked_count).toBe(1);
  });
});

describe("what a change leaves behind", () => {
  it("re-arms the reminders and moves scheduled_at to the new Cairo time", async () => {
    const s = await scene();
    await w.q(`update bookings set reminder_1d_sent_at=now(), reminder_1h_sent_at=now() where id=$1`, [s.booking]);
    const when = inDays(7);
    const target = await w.slot(when, [["individual", s.wk]]);
    expect(await resch(s.booking, target, s.user)).toBe("ok");
    const row = await w.one<any>(`select scheduled_at, reminder_1d_sent_at r1, reminder_1h_sent_at r2 from bookings where id=$1`, [s.booking]);
    expect(row.r1).toBeNull();
    expect(row.r2).toBeNull();
    expect(new Date(row.scheduled_at).getTime()).toBe(when.getTime());
  });

  it("writes an audit row for the client's change", async () => {
    const s = await scene();
    const target = await s.open();
    await resch(s.booking, target, s.user);
    const log = await w.one<any>(`select * from booking_changes where booking_id=$1`, [s.booking]);
    expect(log).toMatchObject({ actor_role: "client", kind: "reschedule", from_slot_id: s.slot, to_slot_id: target });
  });

  it("exposes a context the confirmation mail can be built from", async () => {
    const s = await scene();
    const ctx = await w.fn<any>(`booking_change_context($1)`, [s.booking]);
    expect(ctx).toMatchObject({ booking_id: s.booking, user_id: s.user, slot_id: s.slot, status: "confirmed" });
    expect(ctx.email).toContain("@test.dev");
    expect(new Date(ctx.starts_at).getTime()).toBeGreaterThan(Date.now());
    expect(ctx.title_en).toBe("Workshop");
  });
});

describe("mentor edit and cancel", () => {
  it("moves a session that starts in 2 hours, which a client could not", async () => {
    const s = await scene(120);
    const admin = await w.user("admin");
    const target = await s.open();
    expect(await resch(s.booking, target, s.user)).toBe("too_late");
    expect(await resch(s.booking, target, admin, true)).toBe("ok");
    expect((await w.slotRow(target)).booked_count).toBe(1);
  });

  it("is never limited, and is never counted against the client", async () => {
    const s = await scene();
    const admin = await w.user("admin");
    for (let i = 0; i < 5; i++) expect(await resch(s.booking, await s.open(6 * 24 * 60 + i * 120), admin, true)).toBe("ok");
    expect(await used(s.user)).toBe(0);
    expect(await resch(s.booking, await s.open(20 * 24 * 60), s.user)).toBe("ok");
  });

  it("can move a client onto any open slot, even one not offered for their booking", async () => {
    const s = await scene();
    const admin = await w.user("admin");
    const career = await w.slot(inDays(5), [["career", null]]);
    expect(await resch(s.booking, career, admin, true)).toBe("ok");
  });

  it("still cannot move onto a taken or closed slot", async () => {
    const s = await scene();
    const admin = await w.user("admin");
    const taken = await s.open();
    await w.booking(await w.user(), taken, { type: "individual", workshop: s.wk });
    expect(["unavailable", "slot_taken"]).toContain(await resch(s.booking, taken, admin, true));
    const closed = await w.slot(inDays(5), [["individual", s.wk]], { admin_marked_status: "unavailable" });
    expect(await resch(s.booking, closed, admin, true)).toBe("unavailable");
    await w.assertConsistent();
  });

  it("cancels a confirmed booking: frees the slot, settles the payment, audits it", async () => {
    const s = await scene();
    const admin = await w.user("admin");
    expect(await w.fn(`mentor_cancel_booking($1,$2,'cancel')`, [s.booking, admin])).toBe("ok");
    expect((await w.one(`select status from bookings where id=$1`, [s.booking])).status).toBe("cancelled");
    expect((await w.slotRow(s.slot)).booked_count).toBe(0);
    expect((await w.one(`select status, receipt_validation_status v from payments where booking_id=$1`, [s.booking]))).toMatchObject({ status: "failed", v: "cancelled" });
    expect(await w.one(`select actor_role from booking_changes where booking_id=$1`, [s.booking])).toMatchObject({ actor_role: "mentor" });
    expect(await used(s.user)).toBe(0);
    await w.assertConsistent();
    // the window is on sale again
    expect(await w.booking(await w.user(), s.slot, { type: "individual", workshop: s.wk })).toBeTruthy();
  });

  it("rejecting a receipt records 'rejected' and keeps the notes", async () => {
    const s = await scene();
    const admin = await w.user("admin");
    await w.fn(`mentor_cancel_booking($1,$2,'reject','blurry')`, [s.booking, admin]);
    expect(await w.one(`select receipt_validation_status v, admin_approval_notes_en n from payments where booking_id=$1`, [s.booking]))
      .toMatchObject({ v: "rejected", n: "blurry" });
  });

  it("cancelling twice, or after attendance, is refused", async () => {
    const s = await scene();
    const admin = await w.user("admin");
    expect(await w.fn(`mentor_cancel_booking($1,$2)`, [s.booking, admin])).toBe("ok");
    expect(await w.fn(`mentor_cancel_booking($1,$2)`, [s.booking, admin])).toBe("already_cancelled");
    const done = await scene();
    await w.q(`update bookings set status='attended' where id=$1`, [done.booking]);
    expect(await w.fn(`mentor_cancel_booking($1,$2)`, [done.booking, admin])).toBe("not_editable");
    expect(await w.fn(`mentor_cancel_booking($1,$2)`, ["00000000-0000-0000-0000-000000000000", admin])).toBe("no_booking");
  });

  it("can cancel a free continuation that has no payment row", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const admin = await w.user("admin");
    const parent = await w.booking(u, await w.slot(inDays(3), [["group", wk]]), { type: "group", workshop: wk });
    const cont = await w.booking(u, await w.slot(inDays(6), [["group", wk]]), { type: "group", workshop: wk, continuation: true, parent });
    expect(await w.fn(`mentor_cancel_booking($1,$2)`, [cont, admin])).toBe("ok");
    await w.assertConsistent();
  });
});

describe("paid workshop bundles", () => {
  it("a client cannot cancel the paid first session, but can move it", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const slot = await w.slot(inDays(4), [["group", wk]]);
    const parent = await w.booking(u, slot, { type: "group", workshop: wk });
    expect(await cancel(parent, u)).toBe("bundle_parent");
    expect(await resch(parent, await w.slot(inDays(6), [["group", wk]]), u)).toBe("ok");
    expect(await used(u)).toBe(1);
  });

  it("a client can cancel a free continuation session", async () => {
    const wk = await w.workshop();
    const u = await w.user();
    const parent = await w.booking(u, await w.slot(inDays(3), [["group", wk]]), { type: "group", workshop: wk });
    const cont = await w.booking(u, await w.slot(inDays(6), [["group", wk]]), { type: "group", workshop: wk, continuation: true, parent });
    expect(await cancel(cont, u)).toBe("ok");
  });
});
