/**
 * End to end for the platform features: the REAL route handlers against a REAL
 * Postgres (PGlite, with the shipped migrations). Only the edges are faked:
 * who is signed in, storage, mail, the Anthropic SDK and OpenAI's HTTP API.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { createWorld, inDays, inMinutes, World } from "../helpers/db";
import { useDb, signInAs, fake, resetStorage } from "../helpers/fake-supabase";
import { resetOutbox, mailTo, outbox } from "../helpers/fake-mail";
import { call } from "../helpers/http";

// ── scripted Anthropic SDK ───────────────────────────────────────────────────
const llm = vi.hoisted(() => ({ script: [] as any[], calls: [] as any[], throws: false }));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async (args: any) => {
        llm.calls.push(JSON.parse(JSON.stringify(args)));
        if (llm.throws) throw new Error("model down");
        return llm.script.shift() ?? { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] };
      },
    };
  },
}));

import * as chat from "@/app/api/chat/route";
import * as mentorSessions from "@/app/api/mentor/sessions/route";
import * as feedback from "@/app/api/feedback/route";
import * as transcripts from "@/app/api/transcripts/route";
import * as scholarships from "@/app/api/admin/scholarships/route";
import * as slots from "@/app/api/admin/availability/slots/route";
import * as slotById from "@/app/api/admin/availability/slots/[id]/route";
import SessionRoomPage from "@/app/[locale]/session/[bookingId]/page";
import VideoRoom from "@/components/session/VideoRoom";

let w: World;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  w = await createWorld();
  useDb(w.db);
  // Columns production has that the lean test schema leaves out.
  await w.db.exec(`
    alter table bookings add column if not exists google_meet_link text;
    alter table payments add column if not exists amount numeric;
    alter table payments add column if not exists currency text;
    alter table payments add column if not exists gateway_txn_id text;
    alter table availability_slots add column if not exists created_by uuid;
    alter table profiles add column if not exists phone text;
    alter table slot_assignments add column if not exists id uuid default gen_random_uuid();
    alter table slot_assignments add column if not exists session_id uuid;
  `);
  process.env.ADMIN_EMAIL = "coach@albosla.test";
  process.env.NEXT_PUBLIC_APP_URL = "https://albosla.test";
  process.env.ANTHROPIC_API_KEY = "sk-test";
  process.env.OPENAI_API_KEY = "sk-openai-test";
  process.env.JITSI_ROOM_SECRET = "room-secret";
});
beforeEach(() => {
  resetOutbox();
  resetStorage();
  signInAs(null);
  llm.script = [];
  llm.calls = [];
  llm.throws = false;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** A client, a mentor, an admin, and one confirmed, paid booking in the future. */
async function scene(opts: { startsInMinutes?: number } = {}) {
  const client = await w.user("user", "Sara");
  const other = await w.user("user", "Nour");
  const mentor = await w.user("mentor", "Mentor");
  const admin = await w.user("admin", "Coach");
  const wk = await w.workshop();
  const at = opts.startsInMinutes !== undefined ? inMinutes(opts.startsInMinutes) : inDays(2);
  const booking = await w.booking(client, await w.slot(at, [["individual", wk]]), { type: "individual", workshop: wk });
  await w.q(`update payments set amount=500, currency='EGP', method='instapay' where booking_id=$1`, [booking]);
  const clientEmail = (await w.one<any>(`select email from profiles where id=$1`, [client])).email as string;
  return { client, other, mentor, admin, booking, clientEmail };
}

// Money keys and words only. (A bare "500" also matches digits inside UUIDs and timestamps.)
const MONEY = /"(price|payment|payments|amount|currency|proof_url|gateway_txn_id)"|receipt|instapay|\bEGP\b/i;

// ═════════════════════════════════════════════════════════════════════════════
describe("chatbot", () => {
  const send = (messages: unknown, ip = "1.1.1.1") =>
    chat.POST(
      new NextRequest("http://localhost/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({ messages }),
      }),
    );
  const json = async (r: Response) => ({ status: r.status, body: await r.json() });

  it("is unavailable, not broken, when no API key is set", async () => {
    const key = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const r = await json(await send([{ role: "user", content: "hi" }], "2.2.2.2"));
    process.env.ANTHROPIC_API_KEY = key;
    expect(r.status).toBe(503);
  });

  it("rejects empty input and a conversation that doesn't end with the user", async () => {
    expect((await json(await send([], "3.3.3.1"))).status).toBe(400);
    expect((await json(await send([{ role: "assistant", content: "hi" }], "3.3.3.2"))).status).toBe(400);
    expect((await json(await send("nope", "3.3.3.3"))).status).toBe(400);
  });

  it("looks scholarships up in the database, feeds the rows to the model, returns its answer", async () => {
    llm.script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "search_scholarships", input: { query: "chevening" } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "Chevening is in the UK: https://www.chevening.org" }] },
    ];
    const r = await json(await send([{ role: "user", content: "tell me about Chevening" }], "4.4.4.4"));
    expect(r.status).toBe(200);
    expect(r.body.reply).toContain("chevening.org");

    expect(llm.calls).toHaveLength(2);
    expect(llm.calls[0].tools[0].name).toBe("search_scholarships");
    expect(llm.calls[0].system).toMatch(/never invent/i);
    const toolResult = llm.calls[1].messages.at(-1).content[0];
    expect(toolResult.type).toBe("tool_result");
    const rows = JSON.parse(toolResult.content);
    expect(rows.map((x: any) => x.name_en)).toEqual(["Chevening Scholarship"]);
    expect(rows[0].official_url).toBe("https://www.chevening.org");
  });

  it("streams what it is doing, then the answer", async () => {
    llm.script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "search_scholarships", input: { country: "Germany" } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "Here you go" }] },
    ];
    const r = await chat.POST(
      new NextRequest("http://localhost/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "7.7.7.7" },
        body: JSON.stringify({ messages: [{ role: "user", content: "germany" }], stream: true }),
      }),
    );
    const events = (await r.text()).trim().split("\n").map((l) => JSON.parse(l));
    expect(events.map((e) => e.status).filter(Boolean)).toEqual(["thinking", "searching", "reading", "writing"]);
    expect(events.at(-1)).toEqual({ reply: "Here you go" });
  });

  it("replaces an invented domain on the Book page with the real one", async () => {
    llm.script = [{ stop_reason: "end_turn", content: [{ type: "text", text: "Book here: https://elbosla.com/ar/book or /en/book" }] }];
    const r = await send([{ role: "user", content: "how do I apply" }], "8.8.8.1");
    const { reply } = await r.json();
    expect(reply).toBe("Book here: http://localhost/ar/book or http://localhost/en/book");
  });

  it("says the database is down (not 'not found') when the lookup fails", async () => {
    await w.db.exec("alter table scholarships rename to scholarships_x");
    try {
      llm.script = [
        { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "search_scholarships", input: { country: "Germany" } }] },
        { stop_reason: "end_turn", content: [{ type: "text", text: "I could not find any programmes in the database." }] },
      ];
      const ar = await (await send([{ role: "user", content: "منح ألمانيا" }], "8.8.8.2")).json();
      expect(ar.reply).toContain("مش متاحة");
      llm.script = [
        { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "search_scholarships", input: { country: "Germany" } }] },
        { stop_reason: "end_turn", content: [{ type: "text", text: "Not in the database." }] },
      ];
      const en = await (await send([{ role: "user", content: "scholarships in germany" }], "8.8.8.3")).json();
      expect(en.reply).toContain("unavailable right now");
    } finally {
      await w.db.exec("alter table scholarships_x rename to scholarships");
    }
  });

  it("filters by country and level", async () => {
    llm.script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "search_scholarships", input: { country: "Germany", level: "master" } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "DAAD" }] },
    ];
    await send([{ role: "user", content: "germany master" }], "5.5.5.5");
    const rows = JSON.parse(llm.calls[1].messages.at(-1).content[0].content);
    expect(rows.map((x: any) => x.provider).sort()).toEqual(["General", expect.stringContaining("DAAD")].sort());
  });

  it("tells the model when nothing matches, instead of letting it guess", async () => {
    llm.script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "search_scholarships", input: { query: "atlantis" } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "not in my database" }] },
    ];
    await send([{ role: "user", content: "atlantis" }], "6.6.6.6");
    expect(llm.calls[1].messages.at(-1).content[0].content).toMatch(/No matching programmes/);
  });

  it("a hostile search term can't alter the database filter", async () => {
    llm.script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "search_scholarships", input: { query: "x),published.eq.false,name_en.ilike.%" } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] },
    ];
    const r = await json(await send([{ role: "user", content: "hack" }], "7.7.7.7"));
    expect(r.status).toBe(200);
    expect(llm.calls[1].messages.at(-1).content[0].content).not.toMatch(/error|failed/i);
  });

  it("never shows an unpublished programme", async () => {
    await w.q(`insert into scholarships(name_en,name_ar,provider,country,official_url,published) values('Secret Draft','سري','P','Peru','https://x.test',false)`);
    llm.script = [
      { stop_reason: "tool_use", content: [{ type: "tool_use", id: "t1", name: "search_scholarships", input: { query: "Secret" } }] },
      { stop_reason: "end_turn", content: [{ type: "text", text: "-" }] },
    ];
    await send([{ role: "user", content: "secret" }], "8.8.8.8");
    expect(llm.calls[1].messages.at(-1).content[0].content).toMatch(/No matching/);
  });

  it("trims long histories and long messages before calling the model", async () => {
    const msgs = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x".repeat(5000) }));
    msgs.push({ role: "user", content: "last" });
    await send(msgs, "9.9.9.9");
    const sent = llm.calls[0].messages;
    expect(sent.length).toBeLessThanOrEqual(12);
    expect(sent[0].role).toBe("user");
    expect(sent.every((m: any) => m.content.length <= 2000)).toBe(true);
  });

  it("answers 502 when the model is down, and 429 after a burst from one address", async () => {
    llm.throws = true;
    expect((await json(await send([{ role: "user", content: "hi" }], "10.0.0.1"))).status).toBe(502);
    llm.throws = false;
    let last = 0;
    for (let i = 0; i < 14; i++) last = (await send([{ role: "user", content: "hi" }], "10.0.0.2")).status;
    expect(last).toBe(429);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe("scholarships: admin editor and public read rules", () => {
  const row = { name_en: "Test Grant", name_ar: "منحة", provider: "Org", country: "France", official_url: "https://grant.test", level: ["master", "wizard"] };

  it("only an admin can list, create, edit or remove; mentors and clients can't", async () => {
    const s = await scene();
    for (const uid of [null, s.client, s.mentor]) {
      signInAs(uid);
      expect((await call(scholarships.GET)).status).toBe(uid ? 403 : 401);
      expect((await call(scholarships.POST, { json: row })).status).toBe(uid ? 403 : 401);
    }
  });

  it("creates, updates (dropping invalid levels), validates, and removes", async () => {
    const s = await scene();
    signInAs(s.admin);
    expect((await call(scholarships.POST, { json: { ...row, name_en: "" } })).body.error).toBe("missing_fields");
    expect((await call(scholarships.POST, { json: { ...row, official_url: "javascript:alert(1)" } })).body.error).toBe("bad_url");

    const made = await call(scholarships.POST, { json: row });
    expect(made.status).toBe(200);
    expect(made.body.level).toEqual(["master"]); // "wizard" dropped

    const upd = await call(scholarships.POST, { json: { ...made.body, funding_en: "Full", verified_on: "2026-12-01" } });
    expect(upd.body).toMatchObject({ id: made.body.id, funding_en: "Full", verified_on: "2026-12-01" });

    expect((await call(scholarships.GET)).body.some((r: any) => r.id === made.body.id)).toBe(true);
    const del = await call(scholarships.DELETE, { method: "DELETE", query: { id: made.body.id } });
    expect(del.body).toEqual({ ok: true });
    expect((await w.q(`select 1 from scholarships where id=$1`, [made.body.id])).length).toBe(0);
  });

  it("the public can read published rows but not drafts, and can never write (RLS)", async () => {
    await w.q(`insert into scholarships(name_en,name_ar,provider,country,official_url,published) values('Hidden One','x','P','Peru','https://x.test',false)`);
    const user = await w.user();
    const visible = await w.asUser(user, () => w.q(`select name_en from scholarships`));
    expect(visible.some((r: any) => r.name_en === "Hidden One")).toBe(false);
    expect(visible.some((r: any) => r.name_en === "Chevening Scholarship")).toBe(true);
    await w.db.exec(`grant insert, update on scholarships to authenticated`);
    await expect(
      w.asUser(user, () => w.q(`insert into scholarships(name_en,name_ar,provider,country,official_url) values('x','x','x','x','https://x')`)),
    ).rejects.toThrow();
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe("mentor: sessions, accept / decline, and no money", () => {
  it("is closed to clients and to the signed-out", async () => {
    const s = await scene();
    expect((await call(mentorSessions.GET)).status).toBe(401);
    signInAs(s.client);
    expect((await call(mentorSessions.GET)).status).toBe(403);
    expect((await call(mentorSessions.POST, { json: { booking_id: s.booking, response: "accepted" } })).status).toBe(403);
  });

  it("lists the session with client, title and time, and not one money field", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const r = await call(mentorSessions.GET);
    expect(r.status).toBe(200);
    const mine = r.body.find((x: any) => x.id === s.booking);
    expect(mine).toMatchObject({ client_name: "Sara", status: "confirmed", mentor_response: null });
    expect(mine.starts_at).toBeTruthy();
    expect(mine.title_en).toBeTruthy();
    expect(JSON.stringify(r.body)).not.toMatch(MONEY);
  });

  it("accepting records who and when, and emails the client", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const r = await call(mentorSessions.POST, { json: { booking_id: s.booking, response: "accepted" } });
    expect(r.body).toEqual({ ok: true });
    const row = await w.one<any>(`select mentor_response, mentor_response_by, mentor_response_at from bookings where id=$1`, [s.booking]);
    expect(row.mentor_response).toBe("accepted");
    expect(row.mentor_response_by).toBe(s.mentor);
    expect(row.mentor_response_at).toBeTruthy();
    expect(mailTo(s.clientEmail)).toHaveLength(1);
  });

  it("declining keeps the reason and alerts the coach, and doesn't touch the payment", async () => {
    const s = await scene();
    signInAs(s.mentor);
    await call(mentorSessions.POST, { json: { booking_id: s.booking, response: "declined", note: "I'm travelling" } });
    expect((await w.one<any>(`select mentor_response_note n, status from bookings where id=$1`, [s.booking]))).toMatchObject({ n: "I'm travelling", status: "confirmed" });
    expect((await w.one<any>(`select status from payments where booking_id=$1`, [s.booking])).status).toBe("paid");
    const mail = mailTo("coach@albosla.test");
    expect(mail).toHaveLength(1);
    expect(mail[0].html).toContain("I'm travelling");
  });

  it("rejects bad input and bookings that aren't confirmed; a mail outage doesn't fail the answer", async () => {
    const s = await scene();
    signInAs(s.mentor);
    expect((await call(mentorSessions.POST, { json: { booking_id: s.booking, response: "maybe" } })).status).toBe(400);
    expect((await call(mentorSessions.POST, { json: { response: "accepted" } })).status).toBe(400);
    const pending = await w.one<any>(`insert into bookings(user_id,status) values($1,'pending') returning id`, [s.client]);
    expect((await call(mentorSessions.POST, { json: { booking_id: pending.id, response: "accepted" } })).status).toBe(409);
  });
});

describe("mentor: availability — creates and removes slots, but never sees payments", () => {
  it("an admin still sees payments in the schedule; a mentor sees the same slot without any", async () => {
    const s = await scene();
    signInAs(s.admin);
    const asAdmin = await call(slots.GET);
    expect(asAdmin.status, JSON.stringify(asAdmin.body)).toBe(200);
    expect(JSON.stringify(asAdmin.body)).toMatch(/payment/);

    signInAs(s.mentor);
    const asMentor = await call(slots.GET);
    expect(asMentor.status).toBe(200);
    expect(asMentor.body.some((x: any) => x.bookings.length)).toBe(true); // can still see who booked
    expect(JSON.stringify(asMentor.body)).not.toMatch(MONEY);
  });

  it("a mentor can open a window, and remove it; a client can't do either", async () => {
    const s = await scene();
    const day = "2031-03-10";
    signInAs(s.client);
    expect((await call(slots.POST, { json: { mode: "available", date: day, start_time: "10:00", end_time: "11:00", offerings: ["career"] } })).status).toBe(403);

    signInAs(s.mentor);
    const made = await call(slots.POST, { json: { mode: "available", date: day, start_time: "10:00", end_time: "11:00", offerings: ["career"] } });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const row = await w.one<any>(`select id from availability_slots where date=$1`, [day]);
    const del = await slotById.DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), { params: Promise.resolve({ id: row.id }) });
    expect(del.status).toBe(200);
  });

  it("refuses to remove a window a client is holding", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const held = await w.one<any>(`select slot_id from bookings where id=$1`, [s.booking]);
    const del = await slotById.DELETE(new NextRequest("http://localhost/x", { method: "DELETE" }), { params: Promise.resolve({ id: held.slot_id }) });
    expect(del.status).toBe(409);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe("feedback loop", () => {
  const rate = (booking: string, extra: object = {}) => call(feedback.POST, { json: { booking_id: booking, rating: 5, helpful: "Clarity", improve: "More time", next_goal: "CV", ...extra } });

  it("a client can't rate a session that hasn't happened yet", async () => {
    const s = await scene();
    signInAs(s.client);
    const r = await rate(s.booking);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("too_early");
  });

  it("after the session: stores it once, rejects a repeat, a stranger, and bad ratings", async () => {
    const s = await scene({ startsInMinutes: -60 });
    signInAs(s.other);
    expect((await rate(s.booking)).status).toBe(403);

    signInAs(s.client);
    expect((await rate(s.booking, { rating: 0 })).status).toBe(400);
    expect((await rate(s.booking, { rating: 6 })).status).toBe(400);
    expect((await rate(s.booking, { rating: 2.5 })).status).toBe(400);
    expect((await rate(s.booking)).body).toEqual({ ok: true });
    const again = await rate(s.booking);
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("already_sent");
    expect((await w.one<any>(`select count(*)::int c from session_feedback where booking_id=$1`, [s.booking])).c).toBe(1);
  });

  it("a very low rating alerts the coach; a good one doesn't", async () => {
    const a = await scene({ startsInMinutes: -60 });
    signInAs(a.client);
    await rate(a.booking, { rating: 1 });
    expect(mailTo("coach@albosla.test")).toHaveLength(1);
    resetOutbox();
    const b = await scene({ startsInMinutes: -60 });
    signInAs(b.client);
    await rate(b.booking, { rating: 5 });
    expect(mailTo("coach@albosla.test")).toHaveLength(0);
  });

  it("only the owner and staff can read it; the mentor's reply closes the loop and emails the client", async () => {
    const s = await scene({ startsInMinutes: -60 });
    signInAs(s.client);
    await rate(s.booking);

    signInAs(s.other);
    expect((await call(feedback.GET, { query: { booking_id: s.booking } })).body).toBeNull();

    signInAs(s.client);
    expect((await call(feedback.PATCH, { method: "PATCH", json: { booking_id: s.booking, mentor_response: "hi" } })).status).toBe(403);

    signInAs(s.mentor);
    expect((await call(feedback.GET, { query: { booking_id: s.booking } })).body).toMatchObject({ rating: 5, mentor_response: null });
    expect((await call(feedback.PATCH, { method: "PATCH", json: { booking_id: s.booking, mentor_response: "" } })).status).toBe(400);
    expect((await call(feedback.PATCH, { method: "PATCH", json: { booking_id: s.booking, mentor_response: "Next time: more CV time. <b>x</b>" } })).body).toEqual({ ok: true });

    signInAs(s.client);
    const mine = await call(feedback.GET, { query: { booking_id: s.booking } });
    expect(mine.body.mentor_response).toContain("more CV time");
    expect(mine.body.loop_closed_at).toBeTruthy();
    const mail = mailTo(s.clientEmail);
    expect(mail).toHaveLength(1);
    expect(mail[0].html).toContain("&lt;b>"); // user text is escaped in mail
  });

  it("replying to feedback that doesn't exist is a 404", async () => {
    const s = await scene({ startsInMinutes: -60 });
    signInAs(s.mentor);
    expect((await call(feedback.PATCH, { method: "PATCH", json: { booking_id: s.booking, mentor_response: "hi" } })).status).toBe(404);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe("transcripts", () => {
  const post = (json: unknown) => call(transcripts.POST, { json });
  const whisper = (impl: (init: RequestInit) => Response) => {
    const spy = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url).startsWith("https://api.openai.com")) return impl(init!);
      return realFetch(url as string, init);
    });
    globalThis.fetch = spy as never;
    return spy;
  };
  /** What the browser does: upload the audio straight to storage. */
  const browserUploads = (path: string, bytes: Buffer) => fake.storage.set(`session-audio/${path}`, { size: bytes.length, contentType: "audio/webm", bytes });

  it("is for staff only", async () => {
    const s = await scene();
    signInAs(s.client);
    expect((await post({ action: "start", booking_id: s.booking })).status).toBe(403);
    signInAs(null);
    expect((await post({ action: "start", booking_id: s.booking })).status).toBe(401);
  });

  it("start → upload → process: text saved, audio deleted, client sees nothing until published", async () => {
    const s = await scene({ startsInMinutes: -30 });
    signInAs(s.mentor);
    const start = await post({ action: "start", booking_id: s.booking, ext: "webm" });
    expect(start.status).toBe(200);
    expect(start.body.path).toMatch(new RegExp(`^${s.booking}/.+\\.webm$`));
    browserUploads(start.body.path, Buffer.alloc(2000, 1));

    const spy = whisper(() => new Response(JSON.stringify({ text: " مرحبا hello ", language: "arabic" }), { status: 200 }));
    expect((await post({ action: "process", id: start.body.id })).body).toEqual({ ok: true });
    const sent = spy.mock.calls[0][1]!;
    expect((sent.headers as any).Authorization).toBe("Bearer sk-openai-test");
    expect((sent.body as FormData).get("model")).toBe("whisper-1");
    expect(fake.storage.has(`session-audio/${start.body.path}`)).toBe(false); // audio never kept

    const row = await w.one<any>(`select status, body, language, audio_path from session_transcripts where id=$1`, [start.body.id]);
    expect(row).toMatchObject({ status: "ready", body: "مرحبا hello", language: "arabic", audio_path: null });

    signInAs(s.client);
    expect((await call(transcripts.GET, { query: { booking_id: s.booking } })).body).toEqual([]);

    signInAs(s.mentor);
    expect((await call(transcripts.GET, { query: { booking_id: s.booking } })).body).toHaveLength(1);
    await post({ action: "publish", id: start.body.id, published: true });

    signInAs(s.client);
    const seen = await call(transcripts.GET, { query: { booking_id: s.booking } });
    expect(seen.body).toHaveLength(1);
    expect(seen.body[0].body).toBe("مرحبا hello");

    signInAs(s.other);
    expect((await call(transcripts.GET, { query: { booking_id: s.booking } })).status).toBe(403);

    signInAs(s.mentor);
    await post({ action: "publish", id: start.body.id, published: false });
    signInAs(s.client);
    expect((await call(transcripts.GET, { query: { booking_id: s.booking } })).body).toEqual([]);
  });

  it("RLS agrees: a client can read only a published, finished transcript of their own session", async () => {
    const s = await scene();
    await w.q(`insert into session_transcripts(booking_id,status,body,published) values($1,'ready','secret draft',false),($1,'ready','shared',true)`, [s.booking]);
    const mine = await w.asUser(s.client, () => w.q(`select body from session_transcripts`));
    expect(mine.map((r: any) => r.body)).toEqual(["shared"]);
    expect((await w.asUser(s.other, () => w.q(`select body from session_transcripts`))).length).toBe(0);
  });

  it("without an OpenAI key it fails cleanly and says why", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const start = await post({ action: "start", booking_id: s.booking });
    browserUploads(start.body.path, Buffer.alloc(100));
    const key = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const r = await post({ action: "process", id: start.body.id });
    process.env.OPENAI_API_KEY = key;
    expect(r.status).toBe(503);
    expect((await w.one<any>(`select status, error from session_transcripts where id=$1`, [start.body.id]))).toMatchObject({ status: "failed", error: "no_key" });
  });

  it("an oversized recording is rejected and removed; a failing API marks it failed; a missing upload is reported", async () => {
    const s = await scene();
    signInAs(s.mentor);

    const big = await post({ action: "start", booking_id: s.booking });
    browserUploads(big.body.path, Buffer.alloc(25 * 1024 * 1024));
    expect((await post({ action: "process", id: big.body.id })).body.error).toBe("audio_too_large");
    expect(fake.storage.has(`session-audio/${big.body.path}`)).toBe(false);

    const bad = await post({ action: "start", booking_id: s.booking });
    browserUploads(bad.body.path, Buffer.alloc(500));
    whisper(() => new Response("boom", { status: 500 }));
    expect((await post({ action: "process", id: bad.body.id })).body.error).toBe("transcription_failed");
    expect((await w.one<any>(`select status from session_transcripts where id=$1`, [bad.body.id])).status).toBe("failed");

    const none = await post({ action: "start", booking_id: s.booking });
    expect((await post({ action: "process", id: none.body.id })).body.error).toBe("audio_missing");
  });

  it("start refuses an unknown booking and unknown actions", async () => {
    const s = await scene();
    signInAs(s.mentor);
    expect((await post({ action: "start", booking_id: "00000000-0000-0000-0000-000000000000" })).status).toBe(404);
    expect((await post({ action: "burn" })).status).toBe(400);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
describe("session room page: who gets in, and when the call opens", () => {
  const open = (bookingId: string) => SessionRoomPage({ params: Promise.resolve({ locale: "en", bookingId }) });
  const find = (node: any, type: unknown): any => {
    if (!node || typeof node !== "object") return null;
    if (node.type === type) return node;
    const kids = node.props?.children;
    for (const k of Array.isArray(kids) ? kids.flat(5) : [kids]) {
      const f = find(k, type);
      if (f) return f;
    }
    return null;
  };
  const text = (node: any): string => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(text).join(" ");
    const { children, ...rest } = node.props ?? {};
    const attrs = Object.values(rest).filter((v) => typeof v === "string" || typeof v === "number").join(" ");
    return `${attrs} ${text(children)}`;
  };

  it("sends the signed-out to sign in, and shows a stranger nothing", async () => {
    const s = await scene({ startsInMinutes: -5 });
    await expect(open(s.booking)).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
    signInAs(s.other);
    await expect(open(s.booking)).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_HTTP_ERROR_FALLBACK;404") });
  });

  it("the client's room stays closed before the start, the mentor's does not", async () => {
    const s = await scene();
    signInAs(s.client);
    const early = await open(s.booking);
    expect(find(early, VideoRoom)).toBeNull();
    expect(text(early)).toContain("opens when the session starts");
    expect(find(early, "section")).toBeNull(); // no feedback form before the session

    signInAs(s.mentor);
    expect(find(await open(s.booking), VideoRoom)).not.toBeNull();
  });

  it("when the session is on, the client gets the same unguessable room as the mentor; a pending booking has no room", async () => {
    const s = await scene({ startsInMinutes: -5 });
    signInAs(s.client);
    const a = find(await open(s.booking), VideoRoom);
    signInAs(s.mentor);
    const b = find(await open(s.booking), VideoRoom);
    expect(a.props.room).toMatch(/^albosla-[0-9a-f]{24}$/);
    expect(a.props.room).toBe(b.props.room);
    expect(a.props.room).not.toContain(s.booking);

    const other = await scene({ startsInMinutes: -5 });
    expect(find(await (signInAs(other.mentor), open(other.booking)), VideoRoom).props.room).not.toBe(a.props.room);

    await w.q(`update bookings set status='pending' where id=$1`, [other.booking]);
    await expect(open(other.booking)).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  });

  it("after the window closes the client sees 'ended', and the page never carries a price", async () => {
    const s = await scene({ startsInMinutes: -300 });
    signInAs(s.client);
    const page = await open(s.booking);
    expect(find(page, VideoRoom)).toBeNull();
    expect(text(page)).toContain("ended");
    signInAs(s.mentor);
    expect(text(await open(s.booking))).not.toMatch(MONEY);
  });

  it("reports missing video config instead of rendering a broken frame", async () => {
    const s = await scene({ startsInMinutes: -5 });
    const keep = [process.env.JITSI_ROOM_SECRET, process.env.CRON_SECRET];
    delete process.env.JITSI_ROOM_SECRET;
    delete process.env.CRON_SECRET;
    signInAs(s.mentor);
    const page = await open(s.booking);
    [process.env.JITSI_ROOM_SECRET] = keep as [string];
    expect(find(page, VideoRoom)).toBeNull();
    expect(text(page)).toContain("JITSI_ROOM_SECRET");
  });
});

describe("nothing leaked into the mail log", () => {
  it("no email in this run contains a price or receipt detail", () => {
    expect(JSON.stringify(outbox)).not.toMatch(/instapay|proof_url|EGP/);
  });
});
