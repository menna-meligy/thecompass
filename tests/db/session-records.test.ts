import { describe, it, expect, beforeAll } from "vitest";
import { createWorld, inDays, inHours, World } from "../helpers/db";

let w: World;
beforeAll(async () => {
  w = await createWorld();
  // Supabase gives `authenticated` full privileges on public tables; RLS is what limits it.
  await w.db.exec("grant insert, update, delete on all tables in schema public to authenticated;");
});

type Res = { code: string; id?: string; published?: boolean; published_now?: boolean; paths?: string[]; path?: string };
const create = (b: string, actor: string, role: string, kind: string, body = "", extra: Record<string, unknown> = {}) =>
  w.fn<Res>(`session_entry_create($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`, [
    b, actor, role, kind, body, extra.parent ?? null, extra.due ?? null, extra.publish ?? true,
    JSON.stringify(extra.files ?? []),
  ]);
const update = (e: string, actor: string, role: string, body: string | null, due: string | null = null, pub: boolean | null = null) =>
  w.fn<Res>(`session_entry_update($1,$2,$3,$4,$5,$6)`, [e, actor, role, body, due, pub]);
const del = (e: string, actor: string, role: string) => w.fn<Res>(`session_entry_delete($1,$2,$3)`, [e, actor, role]);
const delFile = (f: string, actor: string, role: string) => w.fn<Res>(`session_file_delete($1,$2,$3)`, [f, actor, role]);
const list = (user: string, viewer: string, role: string) => w.fn<any>(`session_record_list($1,$2,$3)`, [user, viewer, role]);
const file = (booking: string, name = "cv.pdf") => ({ path: `sessions/${booking}/${name}`, name, content_type: "application/pdf", size_bytes: 1234 });

async function scene() {
  const client = await w.user("user", "Client");
  const mentor = await w.user("admin", "Mentor");
  const wk = await w.workshop();
  const slot = await w.slot(inDays(2), [["individual", wk]]);
  const booking = await w.booking(client, slot, { type: "individual", workshop: wk });
  return { client, mentor, wk, booking };
}

describe("who may write", () => {
  it("both sides can leave a note on a confirmed session", async () => {
    const s = await scene();
    expect((await create(s.booking, s.client, "mentee", "note", "my questions")).code).toBe("ok");
    expect((await create(s.booking, s.mentor, "mentor", "note", "bring your CV")).code).toBe("ok");
  });

  it("a client cannot write a summary or an assignment", async () => {
    const s = await scene();
    expect((await create(s.booking, s.client, "mentee", "summary", "x")).code).toBe("forbidden_kind");
    expect((await create(s.booking, s.client, "mentee", "assignment", "x")).code).toBe("forbidden_kind");
  });

  it("a stranger cannot write to someone else's session", async () => {
    const s = await scene();
    const stranger = await w.user();
    expect((await create(s.booking, stranger, "mentee", "note", "hi")).code).toBe("forbidden");
    expect((await create(s.booking, stranger, "mentor", "note", "hi")).code).toBe("forbidden");
  });

  it("claiming to be the mentor requires being an admin", async () => {
    const s = await scene();
    expect((await create(s.booking, s.client, "mentor", "summary", "I am the coach")).code).toBe("forbidden");
  });

  it("even an admin cannot speak as the client of a session that is not theirs", async () => {
    const s = await scene();
    expect((await create(s.booking, s.mentor, "mentee", "note", "pretending")).code).toBe("forbidden");
  });

  it("rejects unknown roles and kinds", async () => {
    const s = await scene();
    expect((await create(s.booking, s.client, "boss", "note", "x")).code).toBe("bad_request");
    expect((await create(s.booking, s.client, "mentee", "gossip", "x")).code).toBe("bad_request");
  });

  it("only real sessions have a record: not cancelled, not unpaid, not missing", async () => {
    const s = await scene();
    const admin = s.mentor;
    await w.fn(`mentor_cancel_booking($1,$2)`, [s.booking, admin]);
    expect((await create(s.booking, s.client, "mentee", "note", "x")).code).toBe("booking_not_active");
    const unpaid = (await w.one<any>(`insert into bookings(user_id,offering_type,status) values($1,'career','pending') returning id`, [s.client])).id;
    expect((await create(unpaid, s.client, "mentee", "note", "x")).code).toBe("booking_not_active");
    expect((await create("00000000-0000-0000-0000-000000000000", s.client, "mentee", "note", "x")).code).toBe("no_booking");
  });

  it("works on attended sessions too (the follow-up happens after)", async () => {
    const s = await scene();
    await w.q(`update bookings set status='attended' where id=$1`, [s.booking]);
    expect((await create(s.booking, s.mentor, "mentor", "summary", "great session")).code).toBe("ok");
  });
});

describe("content rules", () => {
  it("needs words or a file", async () => {
    const s = await scene();
    expect((await create(s.booking, s.client, "mentee", "note", "")).code).toBe("empty");
    expect((await create(s.booking, s.client, "mentee", "note", "   \n ")).code).toBe("empty");
    expect((await create(s.booking, s.client, "mentee", "note", "", { files: [file(s.booking)] })).code).toBe("ok");
  });

  it("caps the length at 5000 characters", async () => {
    const s = await scene();
    expect((await create(s.booking, s.client, "mentee", "note", "x".repeat(5000))).code).toBe("ok");
    expect((await create(s.booking, s.client, "mentee", "note", "x".repeat(5001))).code).toBe("too_long");
  });

  it("caps files at 5 per entry", async () => {
    const s = await scene();
    const five = Array.from({ length: 5 }, (_, i) => file(s.booking, `f${i}.pdf`));
    expect((await create(s.booking, s.client, "mentee", "note", "x", { files: five })).code).toBe("ok");
    expect((await create(s.booking, s.client, "mentee", "note", "x", { files: [...five, file(s.booking, "f6.pdf")] })).code).toBe("too_many_files");
  });

  it("only accepts files from this session's own folder", async () => {
    const s = await scene();
    const other = await scene();
    expect((await create(s.booking, s.client, "mentee", "note", "x", { files: [file(other.booking)] })).code).toBe("bad_file");
    expect((await create(s.booking, s.client, "mentee", "note", "x", { files: [{ path: "payments/receipt.png", name: "r.png" }] })).code).toBe("bad_file");
    expect((await create(s.booking, s.client, "mentee", "note", "x", { files: [{ path: `sessions/${s.booking}/a`, name: "" }] })).code).toBe("bad_file");
  });

  it("a refused entry leaves nothing behind: no entry, no files", async () => {
    const s = await scene();
    const bad = await create(s.booking, s.client, "mentee", "note", "x", {
      files: [file(s.booking, "good.pdf"), { path: "elsewhere/x", name: "x" }],
    });
    expect(bad.code).toBe("bad_file");
    expect(await w.one(`select count(*)::int c from session_entries where booking_id=$1`, [s.booking])).toMatchObject({ c: 0 });
    expect(await w.one(`select count(*)::int c from session_entry_files f join session_entries e on e.id=f.entry_id where e.booking_id=$1`, [s.booking])).toMatchObject({ c: 0 });
  });
});

describe("summary and assignments", () => {
  it("a session has one summary", async () => {
    const s = await scene();
    expect((await create(s.booking, s.mentor, "mentor", "summary", "first")).code).toBe("ok");
    expect((await create(s.booking, s.mentor, "mentor", "summary", "second")).code).toBe("summary_exists");
  });

  it("a session can have many assignments, with an optional due date", async () => {
    const s = await scene();
    const tomorrow = new Date(Date.now() + 36 * 3600e3).toISOString().slice(0, 10);
    expect((await create(s.booking, s.mentor, "mentor", "assignment", "Write your CV", { due: tomorrow })).code).toBe("ok");
    expect((await create(s.booking, s.mentor, "mentor", "assignment", "Read chapter 2")).code).toBe("ok");
  });

  it("refuses a due date in the past, or on anything but an assignment", async () => {
    const s = await scene();
    expect((await create(s.booking, s.mentor, "mentor", "assignment", "x", { due: "2020-01-01" })).code).toBe("bad_due_date");
    expect((await create(s.booking, s.mentor, "mentor", "note", "x", { due: "2999-01-01" })).code).toBe("bad_due_date");
  });

  it("allows an assignment due today (Cairo)", async () => {
    const s = await scene();
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
    expect((await create(s.booking, s.mentor, "mentor", "assignment", "x", { due: today })).code).toBe("ok");
  });
});

describe("replies: the client answers the summary and assignments", () => {
  it("a client replies to a published assignment with text and a file", async () => {
    const s = await scene();
    const a = await create(s.booking, s.mentor, "mentor", "assignment", "Write your CV");
    const r = await create(s.booking, s.client, "mentee", "reply", "Here it is", { parent: a.id, files: [file(s.booking, "my-cv.pdf")] });
    expect(r.code).toBe("ok");
  });

  it("a client can reply to the summary, and the mentor can answer back", async () => {
    const s = await scene();
    const sum = await create(s.booking, s.mentor, "mentor", "summary", "You did great");
    expect((await create(s.booking, s.client, "mentee", "reply", "Thank you! One question…", { parent: sum.id })).code).toBe("ok");
    expect((await create(s.booking, s.mentor, "mentor", "reply", "Sure, ask away", { parent: sum.id })).code).toBe("ok");
  });

  it("a reply needs a parent, and a non-reply cannot have one", async () => {
    const s = await scene();
    const note = await create(s.booking, s.mentor, "mentor", "note", "hello");
    expect((await create(s.booking, s.client, "mentee", "reply", "x")).code).toBe("bad_parent");
    expect((await create(s.booking, s.client, "mentee", "note", "x", { parent: note.id })).code).toBe("bad_parent");
  });

  it("replies stay one level deep", async () => {
    const s = await scene();
    const a = await create(s.booking, s.mentor, "mentor", "assignment", "x");
    const r = await create(s.booking, s.client, "mentee", "reply", "done", { parent: a.id });
    expect((await create(s.booking, s.mentor, "mentor", "reply", "nice", { parent: r.id })).code).toBe("bad_parent");
  });

  it("cannot reply into a different session's thread", async () => {
    const s = await scene();
    const other = await scene();
    const a = await create(other.booking, other.mentor, "mentor", "assignment", "x");
    expect((await create(s.booking, s.client, "mentee", "reply", "sneaky", { parent: a.id })).code).toBe("bad_parent");
  });

  it("cannot reply to something the client cannot see yet (a draft)", async () => {
    const s = await scene();
    const draft = await create(s.booking, s.mentor, "mentor", "summary", "wip", { publish: false });
    expect((await create(s.booking, s.client, "mentee", "reply", "x", { parent: draft.id })).code).toBe("bad_parent");
    expect((await create(s.booking, s.mentor, "mentor", "reply", "x", { parent: draft.id })).code).toBe("bad_parent");
  });
});

describe("drafts and publishing", () => {
  it("a draft summary is invisible to the client and visible to the mentor", async () => {
    const s = await scene();
    const d = await create(s.booking, s.mentor, "mentor", "summary", "private draft", { publish: false });
    expect(d).toMatchObject({ code: "ok", published: false });
    const asClient = await list(s.client, s.client, "mentee");
    expect(asClient.sessions[0].entries).toHaveLength(0);
    const asMentor = await list(s.client, s.mentor, "mentor");
    expect(asMentor.sessions[0].entries).toHaveLength(1);
    expect(asMentor.sessions[0].entries[0].published).toBe(false);
  });

  it("publishing shows it to the client, exactly once, and cannot be undone", async () => {
    const s = await scene();
    const d = await create(s.booking, s.mentor, "mentor", "assignment", "wip", { publish: false });
    expect(await update(d.id!, s.mentor, "mentor", null, null, true)).toMatchObject({ code: "ok", published_now: true });
    expect(await update(d.id!, s.mentor, "mentor", null, null, true)).toMatchObject({ code: "ok", published_now: false });
    expect((await list(s.client, s.client, "mentee")).sessions[0].entries).toHaveLength(1);
    expect((await update(d.id!, s.mentor, "mentor", null, null, false)).code).toBe("cannot_unpublish");
  });

  it("notes and replies are published straight away; only summary/assignment can be drafts", async () => {
    const s = await scene();
    const n = await create(s.booking, s.mentor, "mentor", "note", "x", { publish: false });
    expect(n.published).toBe(true);
  });

  it("finishing a draft is not flagged as an edit", async () => {
    const s = await scene();
    const d = await create(s.booking, s.mentor, "mentor", "summary", "v1", { publish: false });
    await update(d.id!, s.mentor, "mentor", "v2", null, true);
    expect((await w.one<any>(`select edited_at from session_entries where id=$1`, [d.id])).edited_at).toBeNull();
  });
});

describe("editing", () => {
  it("an author edits their own entry, and a published edit is marked as edited", async () => {
    const s = await scene();
    const n = await create(s.booking, s.client, "mentee", "note", "typo");
    expect((await update(n.id!, s.client, "mentee", "fixed")).code).toBe("ok");
    const row = await w.one<any>(`select body, edited_at from session_entries where id=$1`, [n.id]);
    expect(row.body).toBe("fixed");
    expect(row.edited_at).not.toBeNull();
  });

  it("nobody edits someone else's entry, mentor included", async () => {
    const s = await scene();
    const n = await create(s.booking, s.client, "mentee", "note", "mine");
    expect((await update(n.id!, s.mentor, "mentor", "hijack")).code).toBe("forbidden");
    expect((await update(n.id!, s.mentor, "mentee", "hijack")).code).toBe("forbidden");
    const m = await create(s.booking, s.mentor, "mentor", "note", "coach");
    expect((await update(m.id!, s.client, "mentee", "hijack")).code).toBe("forbidden");
    expect((await update(m.id!, s.client, "mentor", "hijack")).code).toBe("forbidden");
    expect((await w.one<any>(`select body from session_entries where id=$1`, [n.id])).body).toBe("mine");
  });

  it("cannot blank an entry that has no files, but can if a file remains", async () => {
    const s = await scene();
    const bare = await create(s.booking, s.client, "mentee", "note", "words");
    expect((await update(bare.id!, s.client, "mentee", "  ")).code).toBe("empty");
    const withFile = await create(s.booking, s.client, "mentee", "note", "words", { files: [file(s.booking)] });
    expect((await update(withFile.id!, s.client, "mentee", "")).code).toBe("ok");
  });

  it("moves an assignment's due date forward, not into the past, and not on a note", async () => {
    const s = await scene();
    const a = await create(s.booking, s.mentor, "mentor", "assignment", "x");
    expect((await update(a.id!, s.mentor, "mentor", null, "2999-01-01")).code).toBe("ok");
    expect((await update(a.id!, s.mentor, "mentor", null, "2020-01-01")).code).toBe("bad_due_date");
    const n = await create(s.booking, s.mentor, "mentor", "note", "x");
    expect((await update(n.id!, s.mentor, "mentor", null, "2999-01-01")).code).toBe("bad_due_date");
  });

  it("is frozen once the session is cancelled", async () => {
    const s = await scene();
    const n = await create(s.booking, s.client, "mentee", "note", "x");
    await w.fn(`mentor_cancel_booking($1,$2)`, [s.booking, s.mentor]);
    expect((await update(n.id!, s.client, "mentee", "later")).code).toBe("booking_not_active");
  });

  it("reports a missing entry", async () => {
    const s = await scene();
    expect((await update("00000000-0000-0000-0000-000000000000", s.client, "mentee", "x")).code).toBe("no_entry");
  });
});

describe("deleting", () => {
  it("an author deletes their own entry and learns which files to remove", async () => {
    const s = await scene();
    const n = await create(s.booking, s.client, "mentee", "note", "x", { files: [file(s.booking, "a.pdf"), file(s.booking, "b.pdf")] });
    const r = await del(n.id!, s.client, "mentee");
    expect(r.code).toBe("ok");
    expect(r.paths).toHaveLength(2);
    expect(await w.one(`select count(*)::int c from session_entry_files where entry_id=$1`, [n.id])).toMatchObject({ c: 0 });
  });

  it("nobody deletes someone else's entry", async () => {
    const s = await scene();
    const n = await create(s.booking, s.client, "mentee", "note", "x");
    expect((await del(n.id!, s.mentor, "mentor")).code).toBe("forbidden");
    expect((await del(n.id!, await w.user(), "mentee")).code).toBe("forbidden");
  });

  it("a thread with replies cannot be deleted from under the replier", async () => {
    const s = await scene();
    const a = await create(s.booking, s.mentor, "mentor", "assignment", "x");
    const r = await create(s.booking, s.client, "mentee", "reply", "done", { parent: a.id });
    expect((await del(a.id!, s.mentor, "mentor")).code).toBe("has_replies");
    expect((await del(r.id!, s.client, "mentee")).code).toBe("ok");
    expect((await del(a.id!, s.mentor, "mentor")).code).toBe("ok");
  });

  it("removes one file, but never the last one of a wordless entry", async () => {
    const s = await scene();
    const n = await create(s.booking, s.client, "mentee", "note", "", { files: [file(s.booking, "a.pdf"), file(s.booking, "b.pdf")] });
    const files = await w.q<any>(`select id from session_entry_files where entry_id=$1`, [n.id]);
    expect((await delFile(files[0].id, s.client, "mentee")).code).toBe("ok");
    expect((await delFile(files[1].id, s.client, "mentee")).code).toBe("empty");
    expect((await delFile(files[1].id, s.mentor, "mentor")).code).toBe("forbidden");
    const withWords = await create(s.booking, s.client, "mentee", "note", "words", { files: [file(s.booking, "c.pdf")] });
    const f = await w.one<any>(`select id from session_entry_files where entry_id=$1`, [withWords.id]);
    expect((await delFile(f.id, s.client, "mentee")).code).toBe("ok");
  });
});

describe("the record as each side sees it", () => {
  it("a client only ever gets their own record, a mentor must be an admin", async () => {
    const s = await scene();
    const other = await w.user();
    expect((await list(s.client, other, "mentee")).code).toBe("forbidden");
    expect((await list(s.client, s.client, "mentor")).code).toBe("forbidden");
    expect((await list(s.client, s.mentor, "mentee")).code).toBe("forbidden");
    expect((await list(s.client, s.mentor, "mentor")).code).toBe("ok");
  });

  it("returns threads with authors, files, 'mine', and replies pointing at their parent", async () => {
    const s = await scene();
    const a = await create(s.booking, s.mentor, "mentor", "assignment", "Write a CV", { files: [file(s.booking, "template.docx")] });
    const r = await create(s.booking, s.client, "mentee", "reply", "Done", { parent: a.id, files: [file(s.booking, "cv.pdf")] });
    const rec = await list(s.client, s.client, "mentee");
    const entries = rec.sessions[0].entries;
    expect(entries.map((e: any) => e.id)).toEqual([a.id, r.id]);
    expect(entries[0]).toMatchObject({ kind: "assignment", author_role: "mentor", mine: false });
    expect(entries[0].files[0]).toMatchObject({ name: "template.docx" });
    expect(entries[1]).toMatchObject({ kind: "reply", parent_id: a.id, mine: true, author_name: "Client" });
    expect(entries[1].files[0].path).toBe(`sessions/${s.booking}/cv.pdf`);
  });

  it("includes session facts: title, time, status", async () => {
    const s = await scene();
    const rec = (await list(s.client, s.client, "mentee")).sessions[0];
    expect(rec).toMatchObject({ booking_id: s.booking, status: "confirmed", title_en: "Workshop", offering_type: "individual", is_upcoming: true });
    expect(rec.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(rec.start_time).toMatch(/^\d{2}:\d{2}$/);
  });

  it("lists upcoming sessions soonest-first, then past sessions latest-first", async () => {
    const client = await w.user();
    const wk = await w.workshop();
    const mk = async (hours: number) => w.booking(client, await w.slot(inHours(hours), [["individual", wk]]), { type: "individual", workshop: wk });
    const [soon, later, recent, old] = [await mk(30), await mk(200), await mk(-30), await mk(-500)];
    const order = (await list(client, client, "mentee")).sessions.map((x: any) => x.booking_id);
    expect(order).toEqual([soon, later, recent, old]);
  });

  it("leaves out cancelled and unconfirmed sessions", async () => {
    const s = await scene();
    const wk = s.wk;
    const cancelled = await w.booking(s.client, await w.slot(inDays(9), [["individual", wk]]), { type: "individual", workshop: wk });
    await w.fn(`mentor_cancel_booking($1,$2)`, [cancelled, s.mentor]);
    await w.q(`insert into bookings(user_id,offering_type,status) values($1,'career','pending')`, [s.client]);
    const ids = (await list(s.client, s.client, "mentee")).sessions.map((x: any) => x.booking_id);
    expect(ids).toEqual([s.booking]);
  });

  it("numbers the sessions of a workshop bundle: 'session 2 of 4'", async () => {
    const client = await w.user();
    const wk = await w.workshop(4);
    const parent = await w.booking(client, await w.slot(inDays(3), [["group", wk]]), { type: "group", workshop: wk });
    await w.fn(`book_continuation($1,$2,$3)`, [client, await w.slot(inDays(6), [["group", wk]]), wk]);
    const sessions = (await list(client, client, "mentee")).sessions;
    const byNumber = Object.fromEntries(sessions.map((x: any) => [x.number, x]));
    expect(byNumber[1]).toMatchObject({ booking_id: parent, total: 4, is_continuation: false });
    expect(byNumber[2]).toMatchObject({ total: 4, is_continuation: true });
  });

  it("an empty record is an empty list, not an error", async () => {
    const nobody = await w.user();
    expect(await list(nobody, nobody, "mentee")).toMatchObject({ code: "ok", sessions: [] });
  });
});

describe("row-level security: direct reads", () => {
  it("a client sees only published entries of their own sessions", async () => {
    const s = await scene();
    const other = await scene();
    await create(s.booking, s.mentor, "mentor", "summary", "published");
    await create(s.booking, s.mentor, "mentor", "assignment", "draft", { publish: false });
    await create(other.booking, other.mentor, "mentor", "summary", "not yours");
    const seen = await w.asUser(s.client, () => w.q(`select body from session_entries order by created_at`));
    expect(seen.map((r: any) => r.body)).toEqual(["published"]);
  });

  it("an admin sees everything, drafts included", async () => {
    const s = await scene();
    await create(s.booking, s.mentor, "mentor", "summary", "published");
    await create(s.booking, s.mentor, "mentor", "assignment", "draft", { publish: false });
    const seen = await w.asUser(s.mentor, () => w.q(`select body from session_entries where booking_id=$1`, [s.booking]));
    expect(seen).toHaveLength(2);
  });

  it("files follow the same visibility as their entry", async () => {
    const s = await scene();
    await create(s.booking, s.mentor, "mentor", "summary", "pub", { files: [file(s.booking, "pub.pdf")] });
    await create(s.booking, s.mentor, "mentor", "assignment", "draft", { publish: false, files: [file(s.booking, "draft.pdf")] });
    const seen = await w.asUser(s.client, () => w.q(`select name from session_entry_files order by name`));
    expect(seen.map((r: any) => r.name)).toEqual(["pub.pdf"]);
  });

  it("a stranger sees nothing", async () => {
    const s = await scene();
    await create(s.booking, s.mentor, "mentor", "summary", "x");
    const stranger = await w.user();
    expect(await w.asUser(stranger, () => w.q(`select * from session_entries`))).toHaveLength(0);
  });

  it("nobody can write directly, whatever their role", async () => {
    const s = await scene();
    for (const who of [s.client, s.mentor]) {
      await expect(
        w.asUser(who, () => w.q(`insert into session_entries(booking_id,author_id,author_role,kind,body) values($1,$2,'mentee','note','x')`, [s.booking, who])),
      ).rejects.toThrow(/row-level security/i);
    }
    const n = await create(s.booking, s.client, "mentee", "note", "keep me");
    await w.asUser(s.client, () => w.q(`update session_entries set body='changed' where id=$1`, [n.id]));
    await w.asUser(s.client, () => w.q(`delete from session_entries where id=$1`, [n.id]));
    expect((await w.one<any>(`select body from session_entries where id=$1`, [n.id])).body).toBe("keep me");
  });

  it("the functions cannot be called by a client directly", async () => {
    const s = await scene();
    await w.db.exec("grant usage on schema public to authenticated;");
    await expect(
      w.asUser(s.client, () => w.q(`select session_entry_create($1,$2,'mentee','note','x')`, [s.booking, s.client])),
    ).rejects.toThrow(/permission denied/i);
  });
});

describe("the mail context", () => {
  it("says who to tell and what it is about", async () => {
    const s = await scene();
    const a = await create(s.booking, s.mentor, "mentor", "assignment", "Do it", { files: [file(s.booking)] });
    const r = await create(s.booking, s.client, "mentee", "reply", "done", { parent: a.id });
    const ctx = await w.fn<any>(`session_entry_context($1)`, [r.id]);
    expect(ctx).toMatchObject({ kind: "reply", author_role: "mentee", parent_kind: "assignment", user_id: s.client, title_en: "Workshop" });
    expect(ctx.client_email).toContain("@test.dev");
    expect((await w.fn<any>(`session_entry_context($1)`, [a.id])).file_count).toBe(1);
  });
});

describe("cascade", () => {
  it("deleting a booking takes its record with it", async () => {
    const s = await scene();
    const n = await create(s.booking, s.client, "mentee", "note", "x", { files: [file(s.booking)] });
    await w.q(`delete from bookings where id=$1`, [s.booking]);
    expect(await w.one(`select count(*)::int c from session_entries where id=$1`, [n.id])).toMatchObject({ c: 0 });
    expect(await w.one(`select count(*)::int c from session_entry_files where entry_id=$1`, [n.id])).toMatchObject({ c: 0 });
  });
});
