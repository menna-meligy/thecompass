/**
 * Serves the UI harness and the REAL API routes on a real Postgres (PGlite).
 *
 *   npx vite-node --config vitest.config.ts tests/e2e/server.ts
 *
 * Identity comes from an `x-test-user` header (what a login cookie would say),
 * everything else is the code that ships: route handlers, SQL functions, mail
 * templates. Mail and storage are recorded instead of sent.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { createWorld, inDays, inHours, inMinutes, World } from "../helpers/db";
import { useDb, signInAs, fake } from "../helpers/fake-supabase";
import { outbox, resetOutbox } from "../helpers/fake-mail";
import * as records from "@/app/api/session-records/route";
import * as change from "@/app/api/bookings/change/route";
import * as cont from "@/app/api/bookings/continue/route";
import * as mentorReschedule from "@/app/api/admin/bookings/reschedule/route";
import * as chatRoute from "@/app/api/chat/route";
import * as feedbackRoute from "@/app/api/feedback/route";
import * as transcriptsRoute from "@/app/api/transcripts/route";
import * as mentorSessionsRoute from "@/app/api/mentor/sessions/route";

const PORT = Number(process.env.PORT ?? 4177);
const OUT = path.resolve(__dirname, ".out");

const routes: Record<string, Record<string, (r: NextRequest) => Promise<Response>>> = {
  "/api/session-records": records as never,
  "/api/bookings/change": change as never,
  "/api/bookings/continue": cont as never,
  "/api/admin/bookings/reschedule": mentorReschedule as never,
  "/api/chat": chatRoute as never,
  "/api/feedback": feedbackRoute as never,
  "/api/transcripts": transcriptsRoute as never,
  "/api/mentor/sessions": mentorSessionsRoute as never,
};

// ── stand-ins for the two outside AI services ────────────────────────────────
/** What OpenAI last received, so a test can see the recording really arrived. */
const openai = { calls: 0, lastSize: 0, lastName: "", lastModel: "" };

/** A tiny Anthropic Messages API: looks things up via the tool, then answers from the result. */
function fakeClaude(body: any) {
  const msgs = body.messages as any[];
  const last = msgs[msgs.length - 1];
  const text = (m: any) => (typeof m.content === "string" ? m.content : "");
  const reply = (content: any[], stop: string) => ({
    id: "msg_test", type: "message", role: "assistant", model: body.model, content, stop_reason: stop,
    stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
  });
  if (Array.isArray(last.content) && last.content[0]?.type === "tool_result") {
    const result = String(last.content[0].content);
    const rows = result.startsWith("[") ? JSON.parse(result) : [];
    if (!rows.length) return reply([{ type: "text", text: "I don't have that programme in my database. Book a session for personal advice." }], "end_turn");
    const lines = rows.map((r: any) => `${r.name_en} (${r.country}): ${r.official_url}`).join("\n");
    return reply([{ type: "text", text: `Here is what I found:\n${lines}\nPlease confirm dates on the official link.` }], "end_turn");
  }
  const t = text(last).toLowerCase();
  if (t.includes("xss")) return reply([{ type: "text", text: "<img src=x onerror=window.__pwned=1> see http://x.test/a" }], "end_turn");
  const input: any = t.includes("chevening") ? { query: "chevening" }
    : t.includes("germany") || text(last).includes("ألمانيا") ? { country: "Germany", level: "master" }
    : { query: "atlantis" };
  return reply([{ type: "tool_use", id: "tu_1", name: "search_scholarships", input }], "tool_use");
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, init?: any) => {
  if (String(url).startsWith("https://api.openai.com/")) {
    const file = (init?.body as FormData).get("file") as File;
    openai.calls++; openai.lastSize = file.size; openai.lastName = file.name; openai.lastModel = String((init.body as FormData).get("model"));
    return new Response(JSON.stringify({ text: "Hello, this is the transcript. مرحبا بكم", language: "english" }), { status: 200 });
  }
  return realFetch(url, init);
}) as typeof fetch;

// ── the world every scenario shares ──────────────────────────────────────────
async function seed(w: World) {
  const ids: Record<string, string> = {};
  const W = (ids.workshop = await w.workshop(4));
  const W2 = (ids.workshop2 = await w.workshop(2));
  await w.q(`update workshops set title_en='Career Design', title_ar='تصميم المسار المهني' where id in ($1,$2)`, [W, W2]);

  ids.coach = await w.user("admin", "Coach Khaled");
  // Slots the clients can move onto / book (all private, 1 seat).
  for (let d = 6; d <= 12; d++) {
    for (const h of [10, 12]) {
      await w.slot(inMinutes(d * 24 * 60 + h * 60 - (new Date().getHours() * 60 + new Date().getMinutes())), [["individual", W]]);
    }
  }
  for (let d = 7; d <= 20; d += 1) await w.slot(inDays(d), [["group", W]]);
  for (let d = 8; d <= 12; d++) await w.slot(inDays(d), [["group", W2]]);

  // Sara: a workshop she paid for, one session attended, one coming up. Has a record.
  ids.sara = await w.user("user", "Sara Ahmed");
  const sPast = await w.slot(inDays(-3), [["group", W]]);
  ids.saraParent = await w.booking(ids.sara, sPast, { type: "group", workshop: W, status: "attended" });
  const sNext = await w.slot(inDays(4), [["group", W]]);
  const c = await w.fn<any>(`book_continuation($1,$2,$3)`, [ids.sara, sNext, W]);
  ids.saraNext = c.booking_id;
  const mk = (booking: string, actor: string, role: string, kind: string, body: string, extra: any = {}) =>
    w.fn<any>(`session_entry_create($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`, [
      booking, actor, role, kind, body, extra.parent ?? null, extra.due ?? null, extra.publish ?? true, JSON.stringify(extra.files ?? []),
    ]);
  await mk(ids.saraParent, ids.coach, "mentor", "summary", "You mapped three roles that fit your strengths. Next step: talk to two people in each.");
  const due = new Date(Date.now() + 3 * 86400e3).toISOString().slice(0, 10);
  const a1 = await mk(ids.saraParent, ids.coach, "mentor", "assignment", "Write a one-page CV draft.", { due });
  ids.assignmentOpen = a1.id;
  const a2 = await mk(ids.saraParent, ids.coach, "mentor", "assignment", "Interview two people in your target role.");
  await mk(ids.saraParent, ids.sara, "mentee", "reply", "Done: here are my notes from both calls.", { parent: a2.id });
  await mk(ids.saraParent, ids.coach, "mentor", "assignment", "DRAFT: reading list (not ready yet)", { publish: false });
  await mk(ids.saraNext, ids.sara, "mentee", "note", "For the next session: I'd like to practise salary negotiation.");

  // Lina: a normal client, a session 5 days away, all 3 changes left.
  ids.lina = await w.user("user", "Lina Hassan");
  const linaSlot = await w.slot(inDays(5), [["individual", W]]);
  ids.linaBooking = await w.booking(ids.lina, linaSlot, { type: "individual", workshop: W });
  ids.linaStartsAt = (await w.one<any>(`select slot_starts_at($1) s`, [linaSlot])).s.toISOString();

  // Omar: session in 3 hours: the 24h window has closed.
  ids.omar = await w.user("user", "Omar Fathy");
  const omarSlot = await w.slot(inHours(3), [["individual", W]]);
  ids.omarBooking = await w.booking(ids.omar, omarSlot, { type: "individual", workshop: W });
  ids.omarStartsAt = (await w.one<any>(`select slot_starts_at($1) s`, [omarSlot])).s.toISOString();

  // Nour: has already used all three changes.
  ids.nour = await w.user("user", "Nour Samir");
  const nourSlot = await w.slot(inDays(6), [["individual", W]]);
  ids.nourBooking = await w.booking(ids.nour, nourSlot, { type: "individual", workshop: W });
  ids.nourStartsAt = (await w.one<any>(`select slot_starts_at($1) s`, [nourSlot])).s.toISOString();
  for (let i = 0; i < 3; i++) {
    await w.q(`insert into booking_changes(booking_id,user_id,actor_id,actor_role,kind) values($1,$2,$2,'client','reschedule')`, [ids.nourBooking, ids.nour]);
  }

  // Huda: paid for the whole workshop, session 1 booked, three to go.
  ids.huda = await w.user("user", "Huda Mostafa");
  const hudaSlot = await w.slot(inDays(6), [["group", W]]);
  ids.hudaParent = await w.booking(ids.huda, hudaSlot, { type: "group", workshop: W });
  ids.hudaStartsAt = (await w.one<any>(`select slot_starts_at($1) s`, [hudaSlot])).s.toISOString();

  // Mariam: paid, receipt under review.
  ids.mariam = await w.user("user", "Mariam Adel");
  await w.booking(ids.mariam, await w.slot(inDays(9), [["group", W]]), { type: "group", workshop: W, status: "pending" });

  // Dina: booked every session of the 2-session workshop.
  ids.dina = await w.user("user", "Dina Yasser");
  await w.booking(ids.dina, await w.slot(inDays(2), [["group", W2]]), { type: "group", workshop: W2 });
  await w.fn(`book_continuation($1,$2,$3)`, [ids.dina, await w.slot(inDays(14), [["group", W2]]), W2]);

  // ── platform features ──────────────────────────────────────────────────────
  ids.mentor = await w.user("mentor", "Mentor Mona");
  // Two future, paid, confirmed sessions waiting for the mentor's answer.
  for (const [key, name, day] of [["rana", "Rana Salem", 8], ["salma", "Salma Nabil", 9]] as const) {
    ids[key] = await w.user("user", name);
    ids[key + "Booking"] = await w.booking(ids[key], await w.slot(inDays(day), [["individual", W]]), { type: "individual", workshop: W });
    await w.q(`update payments set amount=750, currency='EGP', method='instapay' where booking_id=$1`, [ids[key + "Booking"]]);
  }
  // Sessions that already happened, for feedback and transcripts.
  for (const [key, name] of [["yara", "Yara Magdy"], ["yara2", "Yara Two"], ["yara3", "Yara Three"], ["yara4", "Yara Four"], ["yara5", "Yara Five"]] as const) {
    ids[key] = await w.user("user", name);
    ids[key + "Booking"] = await w.booking(ids[key], await w.slot(inMinutes(-90), [["individual", W]]), { type: "individual", workshop: W });
    await w.q(`update payments set amount=750, currency='EGP' where booking_id=$1`, [ids[key + "Booking"]]);
  }

  // Newbie: nothing yet.
  ids.newbie = await w.user("user", "Newbie");
  return ids;
}

// ── the slot list, the way the public availability route returns it ──────────
async function slotsFor(w: World, offering: string | null) {
  const [wid, type] = offering && offering !== "career" ? offering.split(":") : [null, offering === "career" ? "career" : null];
  const rows = await w.q<any>(
    `select s.id, to_char(s.date,'YYYY-MM-DD') date, to_char(s.start_time,'HH24:MI') start_time,
            to_char(s.end_time,'HH24:MI') end_time, s.capacity, s.booked_count, s.committed_offering_type, s.committed_workshop_id,
            (select coalesce(jsonb_agg(jsonb_build_object('offering_type',a.offering_type,'workshop_id',a.workshop_id)),'[]'::jsonb)
               from slot_assignments a where a.slot_id=s.id) offerings
       from availability_slots s
      where s.status='published' and not s.is_day_block and coalesce(s.admin_marked_status,'available')='available'
        and s.booked_count < s.capacity and ((s.date + s.start_time) at time zone 'Africa/Cairo') > now()
      order by s.date, s.start_time`,
  );
  const slots = rows
    .filter((r) => {
      if (!offering) return true;
      if (r.committed_offering_type) return r.committed_offering_type === type && (r.committed_workshop_id ?? null) === (wid ?? null);
      return r.offerings.some((o: any) => o.offering_type === type && (o.workshop_id ?? null) === (wid ?? null));
    })
    .map((r) => ({ id: r.id, date: r.date, start_time: r.start_time, end_time: r.end_time, capacity: 1, booked_count: r.booked_count, seats_left: 1, offerings: r.offerings }));
  return { slots, blockedDates: [] };
}

async function main() {
  const w = await createWorld();
  useDb(w.db);
  process.env.ADMIN_EMAIL = "coach@albosla.test";
  process.env.NEXT_PUBLIC_APP_URL = `http://localhost:${PORT}`;
  process.env.ANTHROPIC_API_KEY = "sk-test";
  process.env.ANTHROPIC_BASE_URL = `http://localhost:${PORT}`;
  process.env.OPENAI_API_KEY = "sk-openai-test";
  await w.db.exec(`
    alter table bookings add column if not exists google_meet_link text;
    alter table payments add column if not exists amount numeric;
    alter table payments add column if not exists currency text;
    alter table payments add column if not exists gateway_txn_id text;
    alter table profiles add column if not exists phone text;`);
  const ids = await seed(w);
  fs.writeFileSync(path.join(OUT, "ids.json"), JSON.stringify(ids, null, 2));

  // fetch handlers run one at a time: the fake sign-in is a single global.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T,>(fn: () => Promise<T>) => (queue = queue.then(fn, fn)) as Promise<T>;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${PORT}`);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const send = (status: number, data: string | Buffer, type = "application/json") => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      res.end(data);
    };

    try {
      // control endpoints for the tests
      if (url.pathname === "/__seed") return send(200, JSON.stringify(ids));
      if (url.pathname === "/__outbox") return send(200, JSON.stringify(outbox));
      if (url.pathname === "/__reset-outbox") { resetOutbox(); return send(200, "{}"); }
      if (url.pathname === "/__storage") return send(200, JSON.stringify([...fake.storage.keys()]));
      if (url.pathname === "/__sql") {
        const { sql, params } = JSON.parse(body.toString() || "{}");
        return send(200, JSON.stringify((await w.q(sql, params ?? [])), (_k, v) => (typeof v === "bigint" ? Number(v) : v)));
      }
      if (url.pathname === "/__openai") return send(200, JSON.stringify(openai));
      if (url.pathname === "/v1/messages") return send(200, JSON.stringify(fakeClaude(JSON.parse(body.toString()))));
      if (url.pathname.startsWith("/__upload/") && req.method === "PUT") {
        fake.storage.set(decodeURIComponent(url.pathname.slice("/__upload/".length)), { size: body.length, contentType: String(req.headers["content-type"] ?? ""), bytes: body });
        return send(200, "{}");
      }
      if (url.pathname === "/api/availability/centralized-slots") {
        return send(200, JSON.stringify(await slotsFor(w, url.searchParams.get("offering"))));
      }

      const handlers = routes[url.pathname];
      if (handlers) {
        const handler = handlers[req.method ?? "GET"];
        if (!handler) return send(405, "{}");
        const uid = (req.headers["x-test-user"] as string) || null;
        const out = await serial(async () => {
          signInAs(uid, null);
          const init: RequestInit = { method: req.method, headers: req.headers as never };
          if (!["GET", "HEAD"].includes(req.method ?? "GET")) init.body = body;
          const r = await handler(new NextRequest(url, init as never));
          return { status: r.status, text: await r.text() };
        });
        return send(out.status, out.text);
      }

      // static harness
      const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const full = path.join(OUT, file);
      if (full.startsWith(OUT) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "text/html";
        return send(200, fs.readFileSync(full), type);
      }
      return send(404, "not found", "text/plain");
    } catch (e) {
      console.error("server error", e);
      return send(500, JSON.stringify({ error: String(e) }));
    }
  });
  server.listen(PORT, () => console.log(`READY http://localhost:${PORT}`));
}

main();
