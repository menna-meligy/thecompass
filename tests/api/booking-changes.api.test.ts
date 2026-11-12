import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createWorld, inDays, inMinutes, World } from "../helpers/db";
import { useDb, signInAs } from "../helpers/fake-supabase";
import { outbox, resetOutbox, mailTo, mailState } from "../helpers/fake-mail";
import { call } from "../helpers/http";
import { GET as changesLeftRoute, POST as changeRoute } from "@/app/api/bookings/change/route";
import { POST as mentorReschedule } from "@/app/api/admin/bookings/reschedule/route";
import { POST as adminAction } from "@/app/api/admin/bookings/action/route";

let w: World;
beforeAll(async () => {
  w = await createWorld();
  useDb(w.db);
  process.env.ADMIN_EMAIL = "coach@albosla.test";
});
beforeEach(() => {
  resetOutbox();
  signInAs(null);
});

async function scene(inMins = 4 * 24 * 60) {
  const wk = await w.workshop();
  const client = await w.user("user", "Sara");
  const mentor = await w.user("admin", "Coach");
  const slot = await w.slot(inMinutes(inMins), [["individual", wk]]);
  const booking = await w.booking(client, slot, { type: "individual", workshop: wk });
  const open = (days = 7) => w.slot(inDays(days), [["individual", wk]]);
  const emailOf = async (u: string) => (await w.one<any>(`select email from profiles where id=$1`, [u])).email as string;
  return { wk, client, mentor, slot, booking, open, emailOf };
}

describe("client: change time", () => {
  it("moves the session, emails the client a confirmation and tells the coach", async () => {
    const s = await scene();
    signInAs(s.client);
    const target = await s.open();
    const r = await call(changeRoute, { json: { booking_id: s.booking, action: "reschedule", new_slot_id: target, locale: "ar" } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, remaining: 2, email_sent: true });

    expect((await w.one<any>(`select slot_id from bookings where id=$1`, [s.booking])).slot_id).toBe(target);
    const toClient = mailTo(await s.emailOf(s.client));
    expect(toClient).toHaveLength(1);
    expect(toClient[0].subject).toContain("اتعدّل");
    expect(toClient[0].html).toContain("كان");
    expect(toClient[0].html).toContain("بقى");
    expect(mailTo("coach@albosla.test")).toHaveLength(1);
  });

  it("sends nothing when the change is refused", async () => {
    const s = await scene(5 * 60);
    signInAs(s.client);
    const r = await call(changeRoute, { json: { booking_id: s.booking, action: "reschedule", new_slot_id: await s.open(), locale: "en" } });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("too_late");
    expect(r.body.message).toContain("24 hours");
    expect(outbox).toHaveLength(0);
  });

  it("answers in the client's language", async () => {
    const s = await scene(5 * 60);
    signInAs(s.client);
    const ar = await call(changeRoute, { json: { booking_id: s.booking, action: "cancel", locale: "ar" } });
    expect(ar.body.message).toContain("ساعة");
    const en = await call(changeRoute, { json: { booking_id: s.booking, action: "cancel", locale: "en" } });
    expect(en.body.message).toContain("hours");
  });

  it("still succeeds if the confirmation email cannot be sent, and says so", async () => {
    const s = await scene();
    signInAs(s.client);
    mailState.failing = true;
    const r = await call(changeRoute, { json: { booking_id: s.booking, action: "reschedule", new_slot_id: await s.open() } });
    expect(r.status).toBe(200);
    expect(r.body.email_sent).toBe(false);
    expect((await w.one<any>(`select count(*)::int c from booking_changes where booking_id=$1`, [s.booking])).c).toBe(1);
  });

  it("needs a login", async () => {
    const s = await scene();
    const r = await call(changeRoute, { json: { booking_id: s.booking, action: "cancel" } });
    expect(r.status).toBe(401);
    expect((await w.one<any>(`select status from bookings where id=$1`, [s.booking])).status).toBe("confirmed");
  });

  it("rejects another client's booking before touching it", async () => {
    const s = await scene();
    signInAs(await w.user());
    const r = await call(changeRoute, { json: { booking_id: s.booking, action: "cancel" } });
    expect(r.status).toBe(403);
    expect((await w.one<any>(`select status from bookings where id=$1`, [s.booking])).status).toBe("confirmed");
  });

  it("validates the request", async () => {
    const s = await scene();
    signInAs(s.client);
    expect((await call(changeRoute, { json: {} })).status).toBe(400);
    expect((await call(changeRoute, { json: { booking_id: s.booking, action: "explode" } })).status).toBe(400);
    expect((await call(changeRoute, { json: { booking_id: s.booking, action: "reschedule" } })).status).toBe(400);
    expect((await call(changeRoute, { json: { booking_id: "00000000-0000-0000-0000-000000000000", action: "cancel" } })).status).toBe(404);
  });

  it("walks the counter down 3, 2, 1, then refuses with a clear message", async () => {
    const s = await scene();
    signInAs(s.client);
    const left: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await call(changeRoute, { json: { booking_id: s.booking, action: "reschedule", new_slot_id: await s.open(8 + i) } });
      left.push(r.body.remaining);
    }
    expect(left).toEqual([2, 1, 0]);
    expect((await call(changesLeftRoute)).body).toEqual({ used: 3, limit: 3, remaining: 0 });
    const fourth = await call(changeRoute, { json: { booking_id: s.booking, action: "reschedule", new_slot_id: await s.open(12), locale: "en" } });
    expect(fourth.status).toBe(409);
    expect(fourth.body.error).toBe("limit_reached");
    expect(fourth.body.message).toContain("3");
  });
});

describe("client: cancel", () => {
  it("cancels, frees the slot, emails the client and the coach", async () => {
    const s = await scene();
    signInAs(s.client);
    const r = await call(changeRoute, { json: { booking_id: s.booking, action: "cancel", locale: "ar" } });
    expect(r.body).toMatchObject({ ok: true, cancelled: true, remaining: 2 });
    expect((await w.slotRow(s.slot)).booked_count).toBe(0);
    const mail = mailTo(await s.emailOf(s.client));
    expect(mail).toHaveLength(1);
    expect(mail[0].subject).toContain("إلغاء");
    expect(mail[0].html).toContain("2 من 3");
    expect(mailTo("coach@albosla.test")).toHaveLength(1);
  });

  it("explains why a paid workshop's first session can't be cancelled", async () => {
    const wk = await w.workshop();
    const client = await w.user();
    const parent = await w.booking(client, await w.slot(inDays(5), [["group", wk]]), { type: "group", workshop: wk });
    signInAs(client);
    const r = await call(changeRoute, { json: { booking_id: parent, action: "cancel", locale: "en" } });
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("bundle_parent");
    expect(r.body.message).toContain("change its time");
  });
});

describe("mentor: change time", () => {
  it("moves a session inside the 24h window and the client is told", async () => {
    const s = await scene(3 * 60);
    signInAs(s.mentor);
    const r = await call(mentorReschedule, { json: { booking_id: s.booking, new_slot_id: await s.open() } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, client_emailed: true });
    const mail = mailTo(await s.emailOf(s.client));
    expect(mail).toHaveLength(1);
    expect(mail[0].html).toContain("المرشد عدّل");
    // The coach editing is not "the client changed it": no notice back to the coach.
    expect(mailTo("coach@albosla.test")).toHaveLength(0);
    expect((await w.one<any>(`select client_changes_used($1) c`, [s.client])).c).toBe(0);
  });

  it("is refused for a client and for a signed-out visitor", async () => {
    const s = await scene();
    const target = await s.open();
    expect((await call(mentorReschedule, { json: { booking_id: s.booking, new_slot_id: target } })).status).toBe(401);
    signInAs(s.client);
    expect((await call(mentorReschedule, { json: { booking_id: s.booking, new_slot_id: target } })).status).toBe(403);
    expect((await w.one<any>(`select slot_id from bookings where id=$1`, [s.booking])).slot_id).toBe(s.slot);
    expect(outbox).toHaveLength(0);
  });

  it("reports a taken slot instead of moving", async () => {
    const s = await scene();
    const taken = await s.open();
    await w.booking(await w.user(), taken, { type: "individual", workshop: s.wk });
    signInAs(s.mentor);
    const r = await call(mentorReschedule, { json: { booking_id: s.booking, new_slot_id: taken } });
    expect(r.status).toBe(409);
    expect(outbox).toHaveLength(0);
  });

  it("can move one client's session to a slot of another offering", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const career = await w.slot(inDays(6), [["career", null]]);
    expect((await call(mentorReschedule, { json: { booking_id: s.booking, new_slot_id: career } })).status).toBe(200);
  });
});

describe("mentor: cancel and reject", () => {
  it("cancelling emails the client (it used to be silent) and frees the slot", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const r = await call(adminAction, { json: { booking_id: s.booking, action: "cancel" } });
    expect(r.body).toMatchObject({ ok: true, status: "cancelled", released: true, email: { delivered: true } });
    expect((await w.slotRow(s.slot)).booked_count).toBe(0);
    const mail = mailTo(await s.emailOf(s.client));
    expect(mail).toHaveLength(1);
    expect(mail[0].subject).toContain("المرشد ألغى");
    expect((await w.one<any>(`select client_changes_used($1) c`, [s.client])).c).toBe(0);
  });

  it("rejecting a receipt sends the 'receipt needs review' mail with the coach's reason", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const r = await call(adminAction, { json: { booking_id: s.booking, action: "reject", notes: "amount does not match" } });
    expect(r.body.ok).toBe(true);
    const mail = mailTo(await s.emailOf(s.client));
    expect(mail).toHaveLength(1);
    expect(mail[0].html).toContain("amount does not match");
    expect((await w.one<any>(`select receipt_validation_status v from payments where booking_id=$1`, [s.booking])).v).toBe("rejected");
  });

  it("escapes a reason that contains markup", async () => {
    const s = await scene();
    signInAs(s.mentor);
    await call(adminAction, { json: { booking_id: s.booking, action: "reject", notes: "<script>alert(1)</script>" } });
    const html = mailTo(await s.emailOf(s.client))[0].html;
    expect(html).not.toContain("<script>");
    expect(html).toContain("&#60;script&#62;");
  });

  it("only an admin may do it, and a repeat is a clean 409", async () => {
    const s = await scene();
    signInAs(s.client);
    expect((await call(adminAction, { json: { booking_id: s.booking, action: "cancel" } })).status).toBe(403);
    signInAs(s.mentor);
    expect((await call(adminAction, { json: { booking_id: s.booking, action: "cancel" } })).status).toBe(200);
    const again = await call(adminAction, { json: { booking_id: s.booking, action: "cancel" } });
    expect(again.status).toBe(409);
    expect(mailTo(await s.emailOf(s.client))).toHaveLength(1);
  });

  it("unknown booking is a 404", async () => {
    const s = await scene();
    signInAs(s.mentor);
    expect((await call(adminAction, { json: { booking_id: "00000000-0000-0000-0000-000000000000", action: "cancel" } })).status).toBe(404);
  });
});
