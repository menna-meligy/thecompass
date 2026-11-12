import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createWorld, inDays, inHours, World } from "../helpers/db";
import { useDb, signInAs } from "../helpers/fake-supabase";
import { resetOutbox, mailTo, outbox } from "../helpers/fake-mail";
import { call } from "../helpers/http";
import { GET, POST } from "@/app/api/bookings/continue/route";
import { bookingApprovedEmail } from "@/lib/email/templates";

let w: World;
beforeAll(async () => {
  w = await createWorld();
  useDb(w.db);
});
beforeEach(() => {
  resetOutbox();
  signInAs(null);
});

async function paid(sessions = 4) {
  const wk = await w.workshop(sessions);
  const client = await w.user("user", "Mona");
  const parent = await w.booking(client, await w.slot(inDays(3), [["group", wk]]), { type: "group", workshop: wk });
  const open = (days: number) => w.slot(inDays(days), [["group", wk]]);
  const email = (await w.one<any>(`select email from profiles where id=$1`, [client])).email as string;
  return { wk, client, parent, open, email };
}

describe("GET: the counter the page shows", () => {
  it("a visitor who is not signed in is simply not eligible", async () => {
    const p = await paid();
    const r = await call(GET, { query: { workshopId: p.wk } });
    expect(r.body).toMatchObject({ eligible: false, sessions: [] });
  });

  it("shows session 1 of 4 booked and 2 as next", async () => {
    const p = await paid();
    signInAs(p.client);
    const r = await call(GET, { query: { workshopId: p.wk } });
    expect(r.body).toMatchObject({ eligible: true, total: 4, used: 1, next_number: 2 });
    expect(r.body.sessions).toHaveLength(1);
  });

  it("says 'awaiting approval' while the receipt is under review", async () => {
    const wk = await w.workshop();
    const client = await w.user();
    await w.booking(client, await w.slot(inDays(3), [["group", wk]]), { type: "group", workshop: wk, status: "pending" });
    signInAs(client);
    const r = await call(GET, { query: { workshopId: wk } });
    expect(r.body).toMatchObject({ eligible: false, awaiting_approval: true });
  });

  it("needs a workshop id", async () => {
    signInAs(await w.user());
    expect((await call(GET)).status).toBe(400);
  });
});

describe("POST: book the next session for free", () => {
  it("books it, emails the confirmation with 'session 2 of 4', and counts down", async () => {
    const p = await paid();
    signInAs(p.client);
    const r = await call(POST, { json: { slotId: await p.open(6), workshopId: p.wk, locale: "ar" } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ success: true, session_number: 2, session_total: 4, remaining: 2, email_sent: true });
    const mail = mailTo(p.email);
    expect(mail).toHaveLength(1);
    expect(mail[0].subject).toContain("2 من 4");
    expect(mail[0].html).toContain("مفيش دفع تاني");
    // And the dashboard counter agrees.
    expect((await call(GET, { query: { workshopId: p.wk } })).body).toMatchObject({ used: 2, next_number: 3 });
  });

  it("books 2, 3 and 4 and then refuses a fifth with a clear message", async () => {
    const p = await paid();
    signInAs(p.client);
    const remaining: number[] = [];
    for (const d of [6, 9, 12]) remaining.push((await call(POST, { json: { slotId: await p.open(d), workshopId: p.wk } })).body.remaining);
    expect(remaining).toEqual([2, 1, 0]);
    const fifth = await call(POST, { json: { slotId: await p.open(15), workshopId: p.wk, locale: "en" } });
    expect(fifth.status).toBe(409);
    expect(fifth.body).toMatchObject({ error: "not_eligible" });
    expect(fifth.body.message).toContain("no sessions left");
    expect(mailTo(p.email)).toHaveLength(3);
    await w.assertConsistent();
  });

  it("refuses a visitor, someone who never paid, and a malformed request", async () => {
    const p = await paid();
    const slot = await p.open(6);
    expect((await call(POST, { json: { slotId: slot, workshopId: p.wk } })).status).toBe(401);
    signInAs(await w.user());
    expect((await call(POST, { json: { slotId: slot, workshopId: p.wk } })).body.error).toBe("not_eligible");
    signInAs(p.client);
    expect((await call(POST, { json: { workshopId: p.wk } })).status).toBe(400);
    expect(outbox).toHaveLength(0);
  });

  it("refuses a slot that is gone and keeps the credit", async () => {
    const p = await paid();
    signInAs(p.client);
    const slot = await p.open(6);
    await w.booking(await w.user(), slot, { type: "group", workshop: p.wk });
    const r = await call(POST, { json: { slotId: slot, workshopId: p.wk } });
    expect(r.status).toBe(409);
    expect((await call(GET, { query: { workshopId: p.wk } })).body.used).toBe(1);
    expect(outbox).toHaveLength(0);
  });

  it("books fine even when the confirmation email cannot be sent", async () => {
    const p = await paid();
    signInAs(p.client);
    const { mailState } = await import("../helpers/fake-mail");
    mailState.failing = true;
    const r = await call(POST, { json: { slotId: await p.open(6), workshopId: p.wk } });
    expect(r.status).toBe(200);
    expect(r.body.email_sent).toBe(false);
    mailState.failing = false;
  });
});

describe("the approval mail for a workshop buyer", () => {
  it("tells them how many sessions are already paid and links to booking them", () => {
    const { html } = bookingApprovedEmail({
      userName: "Mona",
      workshopTitle: "Workshop",
      startsAt: new Date(Date.now() + 86400e3).toISOString(),
      appUrl: "https://albosla.test",
      isFirst: true,
      remainingSessions: 3,
      bookRemainingUrl: "https://albosla.test/ar/workshops/abc",
    });
    expect(html).toContain("فاضلك 3 جلسات");
    expect(html).toContain("https://albosla.test/ar/workshops/abc");
  });

  it("says nothing about free sessions to everyone else", () => {
    const { html } = bookingApprovedEmail({
      userName: "Mona", workshopTitle: "Session", startsAt: new Date().toISOString(), appUrl: "https://x.test",
    });
    expect(html).not.toContain("فاضلك");
  });
});
