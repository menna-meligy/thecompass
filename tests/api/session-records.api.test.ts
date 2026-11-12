import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { createWorld, inDays, World } from "../helpers/db";
import { useDb, signInAs, fake, resetStorage } from "../helpers/fake-supabase";
import { outbox, resetOutbox, mailTo } from "../helpers/fake-mail";
import { call, formOf } from "../helpers/http";
import { GET, POST, PATCH, DELETE } from "@/app/api/session-records/route";
import { MAX_TOTAL_UPLOAD_BYTES } from "@/lib/session-records";

let w: World;
const COACH = "coach@albosla.test";
beforeAll(async () => {
  w = await createWorld();
  useDb(w.db);
  process.env.ADMIN_EMAIL = COACH;
  process.env.NEXT_PUBLIC_APP_URL = "https://albosla.test";
});
beforeEach(() => {
  resetOutbox();
  resetStorage();
  signInAs(null);
});

const PDF = { name: "cv.pdf", type: "application/pdf", bytes: 2000 };

async function scene() {
  const wk = await w.workshop();
  const client = await w.user("user", "Sara");
  const mentor = await w.user("admin", "Coach");
  const booking = await w.booking(client, await w.slot(inDays(2), [["individual", wk]]), { type: "individual", workshop: wk });
  const email = (await w.one<any>(`select email from profiles where id=$1`, [client])).email as string;
  return { wk, client, mentor, booking, email };
}

const post = (booking: string, kind: string, extra: Record<string, string | undefined> = {}, files: Parameters<typeof formOf>[1] = []) =>
  call(POST, { form: formOf({ booking_id: booking, kind, locale: "en", ...extra }, files) });

describe("posting", () => {
  it("the mentor posts a summary: the client is emailed with the text and a link to it", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const r = await post(s.booking, "summary", { body: "You clarified your direction. Next: shortlist 3 roles." });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, published: true, email_sent: true });
    const mail = mailTo(s.email);
    expect(mail).toHaveLength(1);
    expect(mail[0].subject).toContain("ملخص جلستك جاهز");
    expect(mail[0].html).toContain("shortlist 3 roles");
    expect(mail[0].html).toContain(`https://albosla.test/ar/dashboard/roadmap?tab=sessions&session=${s.booking}`);
  });

  it("a draft sends nothing; publishing it later sends exactly one mail", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const draft = await post(s.booking, "summary", { body: "wip", publish: "false" });
    expect(draft.body).toMatchObject({ ok: true, published: false, email_sent: false });
    expect(outbox).toHaveLength(0);

    const pub = await call(PATCH, { method: "PATCH", json: { entry_id: draft.body.id, publish: true } });
    expect(pub.body).toMatchObject({ ok: true, published_now: true, email_sent: true });
    expect(mailTo(s.email)).toHaveLength(1);

    const again = await call(PATCH, { method: "PATCH", json: { entry_id: draft.body.id, publish: true } });
    expect(again.body.published_now).toBe(false);
    expect(mailTo(s.email)).toHaveLength(1);
  });

  it("an assignment carries its due date and files into the client's mail", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const due = new Date(Date.now() + 5 * 86400e3).toISOString().slice(0, 10);
    const r = await post(s.booking, "assignment", { body: "Draft your CV", due_date: due }, [PDF]);
    expect(r.status).toBe(200);
    const html = mailTo(s.email)[0].html;
    expect(html).toContain(due);
    expect(html).toContain("ملفات");
    expect([...fake.storage.keys()].every((k) => k.startsWith(`session-files/sessions/${s.booking}/`))).toBe(true);
    expect(fake.storage.size).toBe(1);
  });

  it("the client replies with a file: the mentor is emailed, the client is not", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const a = await post(s.booking, "assignment", { body: "Draft your CV" });
    resetOutbox();
    signInAs(s.client);
    const r = await post(s.booking, "reply", { body: "Here is my draft", parent_id: a.body.id }, [PDF]);
    expect(r.status).toBe(200);
    expect(mailTo(COACH)).toHaveLength(1);
    expect(mailTo(COACH)[0].subject).toContain("Sara");
    expect(mailTo(COACH)[0].html).toContain(`/ar/admin/clients/${s.client}?tab=sessions&session=${s.booking}`);
    expect(mailTo(s.email)).toHaveLength(0);
  });

  it("a client's text can't inject markup into the mentor's mail", async () => {
    const s = await scene();
    signInAs(s.client);
    await post(s.booking, "note", { body: `<img src=x onerror=alert(1)> <b>hi</b>` });
    const html = mailTo(COACH)[0].html;
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>hi</b>");
    expect(html).toContain("&#60;img");
  });

  it("a client name with markup is escaped too", async () => {
    const s = await scene();
    await w.q(`update profiles set full_name=$2 where id=$1`, [s.client, "<i>Eve</i>"]);
    signInAs(s.client);
    await post(s.booking, "note", { body: "hello" });
    expect(mailTo(COACH)[0].html).not.toContain("<i>Eve</i>");
  });

  it("clients cannot write summaries or assignments, with a message that says why", async () => {
    const s = await scene();
    signInAs(s.client);
    const r = await post(s.booking, "summary", { body: "I am the coach" });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe("forbidden_kind");
    expect(r.body.message).toContain("Only your mentor");
    expect(outbox).toHaveLength(0);
  });

  it("strangers, signed-out visitors and non-sessions are refused", async () => {
    const s = await scene();
    expect((await post(s.booking, "note", { body: "x" })).status).toBe(401);
    signInAs(await w.user());
    expect((await post(s.booking, "note", { body: "x" })).status).toBe(403);
    signInAs(s.client);
    expect((await post("00000000-0000-0000-0000-000000000000", "note", { body: "x" })).status).toBe(404);
    expect((await post(s.booking, "gossip", { body: "x" })).status).toBe(400);
    expect((await post(s.booking, "note", { body: "   " })).body.error).toBe("empty");
  });

  it("an admin who owns the booking speaks as the client, not the coach", async () => {
    const wk = await w.workshop();
    const adminClient = await w.user("admin", "Dual");
    const booking = await w.booking(adminClient, await w.slot(inDays(2), [["individual", wk]]), { type: "individual", workshop: wk });
    signInAs(adminClient);
    expect((await post(booking, "summary", { body: "x" })).body.error).toBe("forbidden_kind");
    expect((await post(booking, "note", { body: "my own note" })).status).toBe(200);
  });
});

describe("files", () => {
  it("rejects too many, wrong type, empty and oversized uploads before storing anything", async () => {
    const s = await scene();
    signInAs(s.client);
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.pdf`, type: "application/pdf", bytes: 100 }));
    expect((await post(s.booking, "note", { body: "x" }, six)).body.error).toBe("too_many_files");
    expect((await post(s.booking, "note", { body: "x" }, [{ name: "a.exe", type: "application/x-msdownload", bytes: 100 }])).body.error).toBe("unsupported_type");
    expect((await post(s.booking, "note", { body: "x" }, [{ name: "a.html", type: "text/html", bytes: 100 }])).status).toBe(415);
    expect((await post(s.booking, "note", { body: "x" }, [{ name: "big.pdf", type: "application/pdf", bytes: MAX_TOTAL_UPLOAD_BYTES + 1 }])).status).toBe(413);
    expect(fake.storage.size).toBe(0);
    expect((await w.one<any>(`select count(*)::int c from session_entries where booking_id=$1`, [s.booking])).c).toBe(0);
  });

  it("accepts exactly the size limit", async () => {
    const s = await scene();
    signInAs(s.client);
    const r = await post(s.booking, "note", { body: "x" }, [{ name: "ok.pdf", type: "application/pdf", bytes: MAX_TOTAL_UPLOAD_BYTES }]);
    expect(r.status).toBe(200);
  });

  it("removes what it stored when the database refuses the entry", async () => {
    const s = await scene();
    await w.fn(`mentor_cancel_booking($1,$2)`, [s.booking, s.mentor]);
    signInAs(s.client);
    const r = await post(s.booking, "note", { body: "late" }, [PDF, { ...PDF, name: "b.pdf" }]);
    expect(r.status).toBe(409);
    expect(r.body.error).toBe("booking_not_active");
    expect(fake.storage.size).toBe(0);
  });

  it("removes the files already stored when a later upload fails", async () => {
    const s = await scene();
    signInAs(s.client);
    fake.failUploadsMatching = /second\.pdf$/;
    const r = await post(s.booking, "note", { body: "x" }, [{ ...PDF, name: "first.pdf" }, { ...PDF, name: "second.pdf" }]);
    expect(r.status).toBe(500);
    expect(r.body.error).toBe("upload_failed");
    expect(fake.storage.size).toBe(0);
    expect((await w.one<any>(`select count(*)::int c from session_entries where booking_id=$1`, [s.booking])).c).toBe(0);
  });

  it("keeps an Arabic file name for display but stores it under a safe path", async () => {
    const s = await scene();
    signInAs(s.client);
    await post(s.booking, "note", { body: "x" }, [{ name: "سيرتي الذاتية.pdf", type: "application/pdf", bytes: 100 }]);
    const f = await w.one<any>(`select f.name, f.path from session_entry_files f join session_entries e on e.id=f.entry_id where e.booking_id=$1`, [s.booking]);
    expect(f.name).toBe("سيرتي الذاتية.pdf");
    expect(f.path).toMatch(new RegExp(`^sessions/${s.booking}/[0-9a-f-]{36}-[A-Za-z0-9._-]+$`));
  });

  it("a path-traversal file name cannot escape the session folder", async () => {
    const s = await scene();
    signInAs(s.client);
    await post(s.booking, "note", { body: "x" }, [{ name: "../../other/evil.pdf", type: "application/pdf", bytes: 100 }]);
    const f = await w.one<any>(`select f.path from session_entry_files f join session_entries e on e.id=f.entry_id where e.booking_id=$1`, [s.booking]);
    expect(f.path.startsWith(`sessions/${s.booking}/`)).toBe(true);
    expect(f.path).not.toContain("..");
    expect(f.path.split("/")).toHaveLength(3);
  });
});

describe("reading the record", () => {
  it("returns signed links and never the storage path", async () => {
    const s = await scene();
    signInAs(s.mentor);
    await post(s.booking, "summary", { body: "Summary" }, [PDF]);
    signInAs(s.client);
    const r = await call(GET);
    expect(r.status).toBe(200);
    expect(r.body.viewer_role).toBe("mentee");
    const file = r.body.sessions[0].entries[0].files[0];
    expect(file.url).toMatch(/^https:\/\/files\.test\/session-files\/sessions\//);
    expect(file.name).toBe("cv.pdf");
    expect(JSON.stringify(r.body)).not.toContain('"path"');
  });

  it("a client sees published entries only; the mentor sees drafts for any client", async () => {
    const s = await scene();
    signInAs(s.mentor);
    await post(s.booking, "summary", { body: "draft", publish: "false" });
    await post(s.booking, "note", { body: "visible" });
    signInAs(s.client);
    expect((await call(GET)).body.sessions[0].entries.map((e: any) => e.body)).toEqual(["visible"]);
    signInAs(s.mentor);
    const asMentor = await call(GET, { query: { user_id: s.client } });
    expect(asMentor.body.viewer_role).toBe("mentor");
    expect(asMentor.body.sessions[0].entries).toHaveLength(2);
  });

  it("a client cannot read someone else's record by passing their id", async () => {
    const s = await scene();
    const other = await scene();
    signInAs(s.client);
    expect((await call(GET, { query: { user_id: other.client } })).status).toBe(403);
    expect((await call(GET, { query: { user_id: s.client } })).status).toBe(200);
  });

  it("needs a login", async () => {
    expect((await call(GET)).status).toBe(401);
  });
});

describe("editing and deleting", () => {
  it("the author edits their note; others cannot", async () => {
    const s = await scene();
    signInAs(s.client);
    const n = await post(s.booking, "note", { body: "typo" });
    expect((await call(PATCH, { method: "PATCH", json: { entry_id: n.body.id, body: "fixed" } })).status).toBe(200);
    signInAs(s.mentor);
    const r = await call(PATCH, { method: "PATCH", json: { entry_id: n.body.id, body: "hijack" } });
    expect(r.status).toBe(403);
    expect((await w.one<any>(`select body from session_entries where id=$1`, [n.body.id])).body).toBe("fixed");
  });

  it("deleting an entry removes its files from storage", async () => {
    const s = await scene();
    signInAs(s.client);
    const n = await post(s.booking, "note", { body: "x" }, [PDF, { ...PDF, name: "b.pdf" }]);
    expect(fake.storage.size).toBe(2);
    expect((await call(DELETE, { method: "DELETE", query: { entry_id: n.body.id } })).status).toBe(200);
    expect(fake.storage.size).toBe(0);
  });

  it("removing one file removes just that object", async () => {
    const s = await scene();
    signInAs(s.client);
    await post(s.booking, "note", { body: "words" }, [PDF, { ...PDF, name: "b.pdf" }]);
    const f = await w.one<any>(`select f.id from session_entry_files f join session_entries e on e.id=f.entry_id where e.booking_id=$1 order by f.name limit 1`, [s.booking]);
    expect((await call(DELETE, { method: "DELETE", query: { file_id: f.id } })).status).toBe(200);
    expect(fake.storage.size).toBe(1);
  });

  it("a thread with replies can't be deleted, with a clear message", async () => {
    const s = await scene();
    signInAs(s.mentor);
    const a = await post(s.booking, "assignment", { body: "Do it" });
    signInAs(s.client);
    await post(s.booking, "reply", { body: "done", parent_id: a.body.id });
    signInAs(s.mentor);
    const r = await call(DELETE, { method: "DELETE", query: { entry_id: a.body.id, locale: "en" } });
    expect(r.status).toBe(409);
    expect(r.body.message).toContain("replies");
  });

  it("insists on exactly one of entry_id / file_id", async () => {
    const s = await scene();
    signInAs(s.client);
    expect((await call(DELETE, { method: "DELETE" })).status).toBe(400);
    expect((await call(DELETE, { method: "DELETE", query: { entry_id: "a", file_id: "b" } })).status).toBe(400);
  });
});
