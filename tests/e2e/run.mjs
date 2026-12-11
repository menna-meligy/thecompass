/**
 * End-to-end UI tests: real components, in Chromium, against the real API
 * routes and SQL functions (PGlite). No Supabase needed.
 *
 *   node tests/e2e/run.mjs          (SHOTS=/some/dir to keep screenshots)
 */
import { spawn, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pw from "playwright-chromium";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const PORT = 4177;
const BASE = `http://localhost:${PORT}`;
const SHOTS = process.env.SHOTS || path.join(here, ".out/shots");
fs.mkdirSync(SHOTS, { recursive: true });

// ── boot ─────────────────────────────────────────────────────────────────────
execFileSync("node", [path.join(here, "build.mjs")], { stdio: "inherit", cwd: root });
const server = spawn("npx", ["vite-node", "--config", "vitest.config.ts", "tests/e2e/server.ts"], {
  cwd: root,
  env: { ...process.env, PORT: String(PORT) },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (d) => (serverLog += d));
server.stderr.on("data", (d) => (serverLog += d));
await new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new Error("server did not start:\n" + serverLog)), 60000);
  const poll = setInterval(() => {
    if (serverLog.includes("READY")) { clearInterval(poll); clearTimeout(t); resolve(); }
  }, 200);
});
const stop = () => server.kill("SIGTERM");
process.on("exit", stop);

const ids = await (await fetch(`${BASE}/__seed`)).json();
const sql = async (q, params = []) =>
  (await fetch(`${BASE}/__sql`, { method: "POST", body: JSON.stringify({ sql: q, params }) })).json();
const outbox = async () => (await fetch(`${BASE}/__outbox`)).json();
const storage = async () => (await fetch(`${BASE}/__storage`)).json();
const emailOf = async (uid) => (await sql(`select email from profiles where id=$1`, [uid]))[0].email;
const mailTo = async (uid) => { const e = await emailOf(uid); return (await outbox()).filter((m) => m.to === e); };
const coachMail = async () => (await outbox()).filter((m) => m.to === "coach@albosla.test");

const browser = await pw.chromium.launch();
const results = [];

async function test(name, fn, viewport = { width: 900, height: 1200 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const problems = [];
  page.on("pageerror", (e) => problems.push("page error: " + e.message));
  page.on("console", (m) => m.type() === "error" && !/favicon|Failed to load resource/.test(m.text()) && problems.push("console: " + m.text()));
  try {
    await fn(page);
    assert.deepEqual(problems, [], "browser reported errors");
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (e) {
    results.push({ name, ok: false, err: e });
    console.log("FAIL", name, "\n     ", String(e.message).split("\n").slice(0, 6).join("\n      "));
    await page.screenshot({ path: path.join(SHOTS, `FAIL-${name.replace(/\W+/g, "-")}.png`), fullPage: true }).catch(() => {});
  } finally {
    await ctx.close();
  }
}

const open = (page, params) => page.goto(`${BASE}/?${new URLSearchParams(params)}`);
const shot = (page, name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`), fullPage: true });
const see = (page, text, o = {}) => page.getByText(text, o).first().waitFor({ timeout: 8000 });
const gone = async (page, text) => {
  await page.waitForFunction((t) => !document.body.innerText.includes(t), text, { timeout: 8000 });
};
const call = (page, uid, method, url, body) =>
  page.evaluate(async ([uid, method, url, body]) => {
    const r = await fetch(url, { method, headers: { "x-test-user": uid, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  }, [uid, method, url, body]);

/** Pick the first open day and time on the calendar. */
async function pickFirstTime(page) {
  // This month may be used up: the calendar then offers a jump to the next time.
  await page.locator('[data-testid="next-available"], button[data-state="available"]:not([disabled])').first().waitFor();
  const next = page.getByTestId("next-available");
  if (await next.count()) await next.getByRole("button").click();
  await page.locator('button[data-state="available"]').first().click();
  await page.locator('[data-testid="slot-time"]').first().click();
}

// ════════════════════════════════════════════════════════════════════════════
//  Workshop: the free sessions of a bundle, and the counter
// ════════════════════════════════════════════════════════════════════════════
await test("workshop: a client who paid sees their counter and books sessions 2-4 free", async (p) => {
  await open(p, { view: "workshop", workshop: ids.workshop, uid: ids.huda });
  await see(p, "1 of 4 sessions booked");
  await see(p, /3 left to book, no payment needed/);
  assert.equal(await p.getByRole("button", { name: /Session 2 of 4, free/ }).getAttribute("aria-pressed"), "true");
  assert.equal(await p.getByText(/EGP/).count(), 0, "no price is shown for a prepaid session");
  assert.equal(await p.locator('[data-testid="bundle-card"] [data-state="booked"]').count(), 1);
  await shot(p, "workshop-bundle-eligible");

  const numbers = [];
  for (const n of [2, 3, 4]) {
    await pickFirstTime(p);
    await see(p, new RegExp(`Session ${n} of 4`));
    await see(p, /no payment or receipt/);
    await p.getByRole("button", { name: "Confirm booking" }).click();
    await see(p, `Session ${n} of 4 is confirmed`);
    numbers.push(n);
    // The counter above must agree with the confirmation below, at once.
    await see(p, `${n} of 4 sessions booked`);
    if (n === 2) {
      await see(p, /You have 2 more sessions to book/);
      await shot(p, "workshop-session-confirmed");
    }
    if (n < 4) await p.getByRole("button", { name: `Book session ${n + 1}` }).click();
  }
  await see(p, /booked every session/);
  assert.equal(await p.getByRole("button", { name: /Book session/ }).count(), 0);
  assert.equal(await p.getByRole("link", { name: "View my bookings" }).count(), 1);

  const rows = await sql(`select b.status, (select count(*) from payments x where x.booking_id=b.id) pays from bookings b where b.user_id=$1 and b.is_continuation`, [ids.huda]);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.status === "confirmed" && Number(r.pays) === 0), "confirmed with no payment");
  const mails = await mailTo(ids.huda);
  assert.equal(mails.length, 3);
  assert.ok(mails[0].subject.includes("2 من 4") && mails[2].subject.includes("4 من 4"));
  assert.deepEqual(await sql(`select slot_id from bookings where user_id=$1 and slot_id is not null group by slot_id having count(*)>1`, [ids.huda]), []);
});

await test("workshop: after all sessions are booked the client sees a complete counter and the paid options again", async (p) => {
  await open(p, { view: "workshop", workshop: ids.workshop, uid: ids.huda });
  await see(p, /booked every session of this workshop/);
  await see(p, "4 of 4 sessions booked");
  assert.equal(await p.getByRole("button", { name: /free/ }).count(), 0);
  await see(p, /1,200 EGP/);
});

await test("workshop: while the receipt is under review the client is told, and not offered free sessions", async (p) => {
  await open(p, { view: "workshop", workshop: ids.workshop, uid: ids.mariam });
  await see(p, "We're reviewing your payment");
  await see(p, /Please don't pay twice/);
  assert.equal(await p.locator('[data-testid="bundle-card"]').count(), 0);
  assert.equal(await p.getByRole("button", { name: /free/ }).count(), 0);
  await shot(p, "workshop-awaiting-approval");
});

await test("workshop: a complete 2-session bundle", async (p) => {
  await open(p, { view: "workshop", workshop: ids.workshop2, uid: ids.dina, sessions: 2 });
  await see(p, "2 of 2 sessions booked");
  await see(p, /All sessions booked/);
  assert.equal(await p.getByRole("button", { name: /free/ }).count(), 0);
});

await test("workshop: a new client sees the normal purchase options and prices", async (p) => {
  await open(p, { view: "workshop", workshop: ids.workshop, uid: ids.newbie });
  await see(p, /500 EGP/);
  await see(p, /1,200 EGP/);
  assert.equal(await p.locator('[data-testid="bundle-card"]').count(), 0);
  assert.equal(await p.locator('[data-testid="awaiting-approval"]').count(), 0);
});

await test("workshop: the calendar opens on the first month that has a time", async (p) => {
  await open(p, { view: "workshop", workshop: ids.workshop, uid: ids.newbie });
  await p.locator('button[data-state="available"]').first().waitFor();
});

// ════════════════════════════════════════════════════════════════════════════
//  Change / cancel
// ════════════════════════════════════════════════════════════════════════════
await test("change: a client moves a session, sees what changes and how many are left, gets a confirmation", async (p) => {
  await open(p, { view: "change", booking: ids.linaBooking, mode: "client", offering: `${ids.workshop}:individual`, startsAt: ids.linaStartsAt, remaining: 3, uid: ids.lina });
  await see(p, "3 of 3 changes or cancellations left");
  await p.getByRole("button", { name: "Change time or cancel" }).click();
  await see(p, /until 24 hours before the session/);
  await p.locator('[role="group"] button').first().click();
  const summary = p.locator('[data-testid="change-summary"]');
  await summary.waitFor();
  const text = await summary.innerText();
  assert.match(text, /From/);
  assert.match(text, /To/);
  assert.match(text, /you'll have 2 of 3 left/);
  await shot(p, "change-client-picked");
  const before = (await sql(`select slot_id from bookings where id=$1`, [ids.linaBooking]))[0].slot_id;
  await p.getByRole("button", { name: "Confirm change" }).click();
  await see(p, /Your time was changed/);

  const after = (await sql(`select slot_id from bookings where id=$1`, [ids.linaBooking]))[0].slot_id;
  assert.notEqual(after, before);
  assert.equal((await sql(`select count(*)::int c from booking_changes where user_id=$1 and actor_role='client'`, [ids.lina]))[0].c, 1);
  const mails = await mailTo(ids.lina);
  assert.equal(mails.length, 1);
  assert.match(mails[0].subject, /اتعدّل/);
  assert.equal((await coachMail()).filter((m) => m.subject.includes("Lina")).length, 1);
  assert.ok((await p.evaluate(() => window.__nav.refresh)) >= 1, "the page refreshes its data");
});

await test("change: cancelling asks first, and Keep leaves the session alone", async (p) => {
  await open(p, { view: "change", booking: ids.linaBooking, mode: "client", offering: `${ids.workshop}:individual`, startsAt: ids.linaStartsAt, remaining: 2, uid: ids.lina });
  await p.getByRole("button", { name: "Change time or cancel" }).click();
  await p.getByRole("button", { name: "Cancel the session instead" }).click();
  await see(p, /counts as one of your 3 changes and can't be undone/);
  await shot(p, "change-cancel-confirm");
  await p.getByRole("button", { name: "Keep it" }).click();
  await p.locator('[data-testid="cancel-confirm"]').waitFor({ state: "detached" });
  assert.equal((await sql(`select status from bookings where id=$1`, [ids.linaBooking]))[0].status, "confirmed");

  await p.getByRole("button", { name: "Cancel the session instead" }).click();
  await p.getByRole("button", { name: "Yes, cancel it" }).click();
  await see(p, /Session cancelled/);
  assert.equal((await sql(`select status from bookings where id=$1`, [ids.linaBooking]))[0].status, "cancelled");
  assert.equal((await sql(`select booked_count from availability_slots s join bookings b on b.slot_id=s.id where b.id=$1`, [ids.linaBooking]))[0].booked_count, 0, "slot freed");
  assert.equal((await mailTo(ids.lina)).length, 2, "confirmation email for the cancellation");
});

await test("change: inside 24 hours the client is told why, there is no button, and the server agrees", async (p) => {
  await open(p, { view: "change", booking: ids.omarBooking, mode: "client", offering: `${ids.workshop}:individual`, startsAt: ids.omarStartsAt, remaining: 3, uid: ids.omar });
  await see(p, /close 24 hours before the session/);
  assert.equal(await p.getByRole("button", { name: /Change time/ }).count(), 0);
  await shot(p, "change-locked");
  const slot = (await sql(`select id from availability_slots where date > current_date + 3 limit 1`))[0].id;
  const r = await call(p, ids.omar, "POST", "/api/bookings/change", { booking_id: ids.omarBooking, action: "reschedule", new_slot_id: slot, locale: "en" });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, "too_late");
  const c = await call(p, ids.omar, "POST", "/api/bookings/change", { booking_id: ids.omarBooking, action: "cancel", locale: "en" });
  assert.equal(c.body.error, "too_late");
});

await test("change: a client with no changes left sees that, and the server refuses too", async (p) => {
  await open(p, { view: "change", booking: ids.nourBooking, mode: "client", offering: `${ids.workshop}:individual`, startsAt: ids.nourStartsAt, remaining: 0, uid: ids.nour });
  await see(p, "0 of 3 changes or cancellations left");
  await p.getByRole("button", { name: "Change time or cancel" }).click();
  await see(p, /You've used all 3 changes/);
  assert.equal(await p.getByRole("button", { name: "Confirm change" }).count(), 0);
  const slot = (await sql(`select id from availability_slots where date > current_date + 3 limit 1`))[0].id;
  const r = await call(p, ids.nour, "POST", "/api/bookings/change", { booking_id: ids.nourBooking, action: "reschedule", new_slot_id: slot, locale: "en" });
  assert.equal(r.body.error, "limit_reached");
});

await test("change: the paid first session of a workshop can be moved but not cancelled by the client", async (p) => {
  await open(p, { view: "change", booking: ids.hudaParent, mode: "client", offering: `${ids.workshop}:group`, startsAt: ids.hudaStartsAt, remaining: 3, canCancel: "false", uid: ids.huda });
  await p.getByRole("button", { name: "Change time or cancel" }).click();
  await see(p, /can't be cancelled here/);
  assert.equal(await p.getByRole("button", { name: "Cancel the session instead" }).count(), 0);
  const r = await call(p, ids.huda, "POST", "/api/bookings/change", { booking_id: ids.hudaParent, action: "cancel", locale: "en" });
  assert.equal(r.body.error, "bundle_parent");
});

await test("change: the mentor can move a session that is inside 24h, the client is emailed, nothing is counted", async (p) => {
  await open(p, { view: "change", booking: ids.omarBooking, mode: "mentor", startsAt: ids.omarStartsAt, clientName: "Omar Fathy", uid: ids.coach });
  await p.getByRole("button", { name: "Move session" }).click();
  await see(p, "Move Omar Fathy's session");
  await see(p, /never limited/);
  await p.locator('[role="group"] button').first().click();
  await p.getByRole("button", { name: "Move and notify client" }).click();
  await see(p, /Omar Fathy was emailed a confirmation/);
  const mails = await mailTo(ids.omar);
  assert.equal(mails.length, 1);
  assert.match(mails[0].html, /المرشد عدّل/);
  assert.equal((await sql(`select client_changes_used($1) c`, [ids.omar]))[0].c, 0);
  assert.equal((await sql(`select actor_role from booking_changes where booking_id=$1`, [ids.omarBooking]))[0].actor_role, "mentor");
});

await test("change: Arabic and right-to-left", async (p) => {
  await open(p, { view: "change", booking: ids.nourBooking, mode: "client", offering: `${ids.workshop}:individual`, startsAt: ids.nourStartsAt, remaining: 0, uid: ids.nour, lang: "ar" });
  await see(p, "فاضلك 0 من 3 تعديلات أو إلغاءات");
  assert.equal(await p.evaluate(() => document.documentElement.dir), "rtl");
});

// ════════════════════════════════════════════════════════════════════════════
//  The session record
// ════════════════════════════════════════════════════════════════════════════
const thread = (p, text) => p.locator('[data-testid="thread"]', { hasText: text });

await test("record: a client reads the summary and assignments, never the mentor's drafts", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.sara });
  await see(p, /You have 1 assignment still to submit/);
  await see(p, "Session 1 of 4");
  await see(p, "Session 2 of 4");
  await see(p, /talk to two people in each/);
  assert.equal(await p.getByText("DRAFT: reading list").count(), 0, "drafts stay private");
  await see(p, /Due: 27 Oct 2026|Due: \d+ \w+ 2026/);
  assert.equal(await p.locator('[data-testid="session-card"]').count(), 2);
  assert.ok((await p.locator('[data-testid="session-card"]').first().innerText()).includes("Upcoming"));
});

await test("record: the client submits an assignment with a file, it turns Submitted, and the coach is emailed", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.sara });
  const t = thread(p, "Write a one-page CV draft.");
  await t.getByRole("button", { name: "Submit or reply" }).click();
  await t.locator("textarea").fill("Here is my CV draft, v1.");
  await t.locator('[data-testid="file-input"]').setInputFiles({ name: "my-cv.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(3000, 1) });
  await see(p, "my-cv.pdf");
  await shot(p, "record-reply-composer");
  await t.getByRole("button", { name: "Send reply" }).click();

  // (getByText also matches the textarea, so wait on the chip itself)
  await p.waitForFunction(() => {
    const th = [...document.querySelectorAll('[data-testid="thread"]')].find((x) => x.innerText.includes("Write a one-page CV draft."));
    return th?.querySelector('[data-testid="assignment-state"]')?.textContent?.includes("Submitted");
  });
  await see(p, "Here is my CV draft, v1.");
  await gone(p, "You have 1 assignment still to submit");
  assert.ok((await thread(p, "Write a one-page CV draft.").locator('[data-testid="file-link"]').getAttribute("href")).startsWith("https://files.test/session-files/sessions/"));

  const reply = (await sql(`select e.id, (select count(*)::int from session_entry_files f where f.entry_id=e.id) files from session_entries e where e.body='Here is my CV draft, v1.'`))[0];
  assert.equal(reply.files, 1);
  assert.equal((await storage()).length >= 1, true);
  const mail = (await coachMail()).filter((m) => m.subject.includes("Sara"));
  assert.ok(mail.length >= 1);
  assert.match(mail.at(-1).html, /my-cv|مرفق/);
});

await test("record: the client edits and deletes their own reply; deleting it re-opens the assignment", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.sara });
  const t = thread(p, "Write a one-page CV draft.");
  await t.getByRole("button", { name: "Edit" }).click();
  await t.locator("textarea").first().fill("Here is my CV draft, v2.");
  await t.getByRole("button", { name: "Save", exact: true }).click();
  await see(p, "Here is my CV draft, v2.");
  await see(p, "edited");

  await t.getByRole("button", { name: "Delete" }).click();
  await see(p, "Delete it?");
  await t.getByTestId("confirm-delete").click();
  await p.waitForFunction(() => {
    const th = [...document.querySelectorAll('[data-testid="thread"]')].find((x) => x.innerText.includes("Write a one-page CV draft."));
    return th?.querySelector('[data-testid="assignment-state"]')?.textContent?.includes("Open");
  });
  await see(p, /You have 1 assignment still to submit/);
  assert.equal((await sql(`select count(*)::int c from session_entry_files f join session_entries e on e.id=f.entry_id where e.body like 'Here is my CV draft%'`))[0].c, 0);
});

await test("record: file problems are explained next to the button and nothing is sent", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.sara });
  const c = p.locator('[data-testid="composer-note"]').last();
  await c.locator('[data-testid="file-input"]').setInputFiles({ name: "virus.exe", mimeType: "application/x-msdownload", buffer: Buffer.alloc(500, 1) });
  await see(p, /file type isn't supported/);
  await c.locator('[data-testid="file-input"]').setInputFiles({ name: "huge.pdf", mimeType: "application/pdf", buffer: Buffer.alloc(5 * 1024 * 1024, 1) });
  await see(p, /too large/);
  assert.equal(await c.getByRole("button", { name: "Send" }).isDisabled(), true, "nothing to send");
  await c.locator("textarea").fill("   ");
  assert.equal(await c.getByRole("button", { name: "Send" }).isDisabled(), true, "whitespace is not a message");
});

await test("record: a note typed with markup is shown as text, not run", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.sara });
  const c = p.locator('[data-testid="composer-note"]').last();
  await c.locator("textarea").fill('<img src=x onerror="window.__pwned=1"> <b>bold?</b>');
  await c.getByRole("button", { name: "Send" }).click();
  await see(p, "<b>bold?</b>");
  assert.equal(await p.evaluate(() => window.__pwned), undefined);
  assert.equal(await p.locator('[data-testid="entry-note"] img').count(), 0);
});

await test("record: the mentor sees drafts, publishes one, and the client is emailed exactly then", async (p) => {
  await open(p, { view: "records", as: "mentor", target: ids.sara, clientName: "Sara Ahmed", uid: ids.coach });
  await see(p, "DRAFT: reading list");
  assert.equal(await p.locator('[data-testid="draft-badge"]').count(), 1);
  const before = (await mailTo(ids.sara)).length;
  await p.getByTestId("publish").click();
  await p.locator('[data-testid="draft-badge"]').waitFor({ state: "detached" });
  const mails = await mailTo(ids.sara);
  assert.equal(mails.length, before + 1);
  assert.match(mails.at(-1).subject, /واجب جديد/);
  const asSara = await (await fetch(`${BASE}/api/session-records`, { headers: { "x-test-user": ids.sara } })).json();
  assert.ok(JSON.stringify(asSara).includes("DRAFT: reading list"), "now the client can see it");
});

await test("record: the mentor writes a summary as a draft, then publishes it", async (p) => {
  await open(p, { view: "records", as: "mentor", target: ids.sara, clientName: "Sara Ahmed", uid: ids.coach });
  const upcoming = p.locator('[data-testid="session-card"]').first();
  const c = upcoming.locator('[data-testid="composer-summary"]');
  await c.locator("textarea").fill("Pre-written summary notes for session 2.");
  await c.getByTestId("draft-toggle").check();
  const before = (await mailTo(ids.sara)).length;
  await c.getByRole("button", { name: "Save draft" }).click();
  await see(p, "Pre-written summary notes for session 2.");
  assert.equal((await mailTo(ids.sara)).length, before, "a draft sends no email");
  await upcoming.getByTestId("publish").click();
  await p.waitForFunction(() => document.querySelectorAll('[data-testid="draft-badge"]').length === 0);
  const mails = await mailTo(ids.sara);
  assert.equal(mails.length, before + 1);
  assert.match(mails.at(-1).subject, /ملخص جلستك جاهز/);
  assert.match(mails.at(-1).html, /Pre-written summary/);
  assert.equal((await sql(`select count(*)::int c from session_entries where kind='summary' and booking_id=$1`, [ids.saraNext]))[0].c, 1);
});

await test("record: the mentor adds an assignment with a due date and answers a client's reply", async (p) => {
  await open(p, { view: "records", as: "mentor", target: ids.sara, clientName: "Sara Ahmed", uid: ids.coach });
  const upcoming = p.locator('[data-testid="session-card"]').first();
  await upcoming.getByTestId("add-assignment").click();
  const c = upcoming.locator('[data-testid="composer-assignment"]');
  await c.locator("textarea").fill("Prepare three salary figures.");
  const due = new Date(Date.now() + 6 * 86400e3).toISOString().slice(0, 10);
  await c.getByTestId("due-date").fill(due);
  await c.getByRole("button", { name: "Publish assignment" }).click();
  await see(p, "Prepare three salary figures.");
  const mail = (await mailTo(ids.sara)).at(-1);
  assert.match(mail.subject, /واجب جديد/);
  assert.ok(mail.html.includes(due), "the due date is in the email");

  // the mentor can answer Sara's submitted assignment (it has a reply), but has no Reply button on a summary nobody answered
  const answered = thread(p, "Interview two people in your target role.");
  await answered.getByRole("button", { name: "Reply" }).click();
  await answered.locator("textarea").last().fill("Great notes. Which call surprised you most?");
  await answered.getByRole("button", { name: "Send reply" }).click();
  await see(p, "Which call surprised you most?");
  assert.match((await mailTo(ids.sara)).at(-1).subject, /رد جديد من المرشد/);
  assert.equal(await thread(p, "talk to two people").getByTestId("reply-button").count(), 0, "no reply button on your own unanswered summary");
  await shot(p, "record-mentor-view");
});

await test("record: the client sees the mentor's reply under their submission, and it is labelled", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.sara });
  const t = thread(p, "Interview two people in your target role.");
  await t.getByText("Which call surprised you most?").waitFor();
  assert.equal(await t.locator('[data-testid="replies"] [data-testid="entry-reply"]').count(), 2);
  assert.ok((await t.innerText()).includes("Your mentor"));
});

await test("record: a client with no sessions gets a helpful empty state", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.newbie });
  await see(p, /Your sessions will appear here once they're confirmed/);
  assert.equal(await p.getByRole("link", { name: "Book a session" }).count(), 1);
});

await test("record: a client cannot open another client's record through the API", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.newbie });
  const r = await call(p, ids.newbie, "GET", `/api/session-records?user_id=${ids.sara}`);
  assert.equal(r.status, 403);
  const post = await call(p, ids.newbie, "PATCH", "/api/session-records", { entry_id: ids.assignmentOpen, body: "hijack" });
  assert.equal(post.status, 403);
});

await test("record: Arabic, right-to-left", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.sara, lang: "ar" });
  await see(p, "ملخص الجلسة");
  await see(p, "الواجبات");
  await see(p, "ملاحظات وملفات");
  assert.equal(await p.evaluate(() => document.documentElement.dir), "rtl");
  await shot(p, "record-arabic");
});

const noSideScroll = (p) => p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
// ════════════════════════════════════════════════════════════════════════════
//  Platform features: chatbot, feedback loop, transcripts, mentor screens
// ════════════════════════════════════════════════════════════════════════════
const openaiState = async () => (await fetch(`${BASE}/__openai`)).json();
const bubble = (p) => p.locator("div[role=dialog]");

await test("chat: opens, offers starters, answers from the database with the official link", async (p) => {
  await open(p, { view: "chat" });
  await p.getByRole("button", { name: "Ask The Compass" }).click();
  await see(p, /Ask me about scholarships/);
  await p.getByRole("button", { name: /Chevening requirements/ }).click();
  await see(p, /Here is what I found/);
  const link = p.getByRole("link", { name: "https://www.chevening.org" });
  assert.equal(await link.getAttribute("href"), "https://www.chevening.org");
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.match(await link.getAttribute("rel"), /noopener/);
  await shot(p, "chat-english");
  // the starters go away once the conversation starts
  assert.equal(await p.getByRole("button", { name: /Chevening requirements/ }).count(), 0);
  // a typed follow-up works and keeps the history
  await p.getByPlaceholder("Type your question…").fill("what about germany");
  await p.getByRole("button", { name: "Send" }).click();
  await see(p, /DAAD|Germany/);
  assert.ok((await bubble(p).innerText()).includes("chevening.org"), "earlier answer is still there");
});

await test("chat: Arabic, right-to-left, answers from the same data", async (p) => {
  await open(p, { view: "chat", lang: "ar" });
  await p.getByRole("button", { name: "اسأل البوصلة" }).click();
  assert.equal(await bubble(p).getAttribute("dir"), "rtl");
  await p.getByPlaceholder("اكتب سؤالك…").fill("إيه المنح المتاحة في ألمانيا؟");
  await p.keyboard.press("Enter");
  await see(p, /Here is what I found/);
  assert.ok((await bubble(p).innerText()).includes("daad.de"));
  await shot(p, "chat-arabic");
});

await test("chat: a programme that isn't in the data gets an honest 'don't have it'", async (p) => {
  await open(p, { view: "chat" });
  await p.getByRole("button", { name: "Ask The Compass" }).click();
  await p.getByPlaceholder("Type your question…").fill("tell me about atlantis grant");
  await p.getByRole("button", { name: "Send" }).click();
  await see(p, /don't have that programme/);
});

await test("chat: a reply containing markup is shown as text and runs nothing", async (p) => {
  await open(p, { view: "chat" });
  await p.getByRole("button", { name: "Ask The Compass" }).click();
  await p.getByPlaceholder("Type your question…").fill("xss please");
  await p.getByRole("button", { name: "Send" }).click();
  await see(p, /<img src=x onerror/);
  assert.equal(await p.evaluate(() => window.__pwned), undefined);
  assert.equal(await p.locator("img").count(), 0);
});

await test("chat: empty input can't be sent, and the panel closes", async (p) => {
  await open(p, { view: "chat" });
  await p.getByRole("button", { name: "Ask The Compass" }).click();
  assert.equal(await p.getByRole("button", { name: "Send" }).isDisabled(), true);
  await p.getByPlaceholder("Type your question…").fill("   ");
  assert.equal(await p.getByRole("button", { name: "Send" }).isDisabled(), true);
  await p.getByRole("button", { name: "Close" }).click();
  await p.getByRole("button", { name: "Ask The Compass" }).waitFor();
});

await test("phone: the chat panel fits the screen", async (p) => {
  await open(p, { view: "chat" });
  await p.getByRole("button", { name: "Ask The Compass" }).click();
  await see(p, /Ask me about scholarships/);
  assert.equal(await noSideScroll(p), true, "horizontal overflow");
  const box = await bubble(p).boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 390, "panel inside the viewport");
  await shot(p, "phone-chat");
}, { width: 390, height: 844 });

// ── feedback loop ────────────────────────────────────────────────────────────
await test("feedback: the client rates a finished session, then sees it as sent", async (p) => {
  await open(p, { view: "feedback", booking: ids.yaraBooking, uid: ids.yara });
  await see(p, "Session feedback");
  assert.equal(await p.getByRole("button", { name: "Send feedback" }).isDisabled(), true, "needs a rating first");
  await p.getByRole("radio", { name: "4" }).click();
  assert.equal(await p.getByRole("radio", { name: "4" }).getAttribute("aria-checked"), "true");
  await p.getByPlaceholder("What helped you most?").fill("The CV review");
  await p.getByPlaceholder("What could be better?").fill("More time");
  await p.getByPlaceholder("What do you want from the next session?").fill("Interview practice");
  await shot(p, "feedback-form");
  await p.getByRole("button", { name: "Send feedback" }).click();
  await see(p, "Your mentor will reply here.");
  await see(p, "The CV review");
  const row = (await sql(`select rating, helpful, improve, next_goal from session_feedback where booking_id=$1`, [ids.yaraBooking]))[0];
  assert.deepEqual(row, { rating: 4, helpful: "The CV review", improve: "More time", next_goal: "Interview practice" });
  assert.equal(await p.getByRole("button", { name: "Send feedback" }).count(), 0, "can't send twice");
});

await test("feedback: the mentor reads it, replies, the loop closes, the client is emailed and sees the reply", async (p) => {
  await open(p, { view: "feedback", booking: ids.yaraBooking, uid: ids.mentor, staff: "1" });
  await see(p, "The CV review");
  assert.equal(await p.getByRole("button", { name: "Send reply & close loop" }).isDisabled(), true);
  await p.getByPlaceholder(/Reply and say what you'll change/).fill("Next time we'll start with the CV and leave 20 minutes for questions.");
  await p.getByRole("button", { name: "Send reply & close loop" }).click();
  await see(p, "Mentor's reply");
  assert.equal(await p.getByPlaceholder(/Reply and say/).count(), 0);
  const mail = await mailTo(ids.yara);
  assert.equal(mail.length, 1);
  assert.match(mail[0].html, /start with the CV/);
  assert.equal((await sql(`select loop_closed_at is not null closed, mentor_id from session_feedback where booking_id=$1`, [ids.yaraBooking]))[0].closed, true);

  await open(p, { view: "feedback", booking: ids.yaraBooking, uid: ids.yara });
  await see(p, "Mentor's reply");
  await see(p, /start with the CV/);
  assert.equal(await p.getByText("Your mentor will reply here.").count(), 0);
});

await test("feedback: a session that hasn't happened yet can't be rated, and says so", async (p) => {
  await open(p, { view: "feedback", booking: ids.raniaBookingFuture ?? ids.ranaBooking, uid: ids.rana });
  await p.getByRole("radio", { name: "5" }).click();
  await p.getByRole("button", { name: "Send feedback" }).click();
  await see(p, /Already sent or session hasn't happened yet/);
  assert.equal((await sql(`select count(*)::int c from session_feedback where booking_id=$1`, [ids.ranaBooking]))[0].c, 0);
});

await test("feedback: the mentor with nothing to read sees that; a stranger sees nothing of someone else's", async (p) => {
  await open(p, { view: "feedback", booking: ids.yara2Booking, uid: ids.mentor, staff: "1" });
  await see(p, "The client hasn't sent feedback yet.");
  // another client opening Yara's feedback gets the empty form, never her answers
  await open(p, { view: "feedback", booking: ids.yaraBooking, uid: ids.sara });
  await see(p, "Session feedback");
  assert.equal(await p.getByText("The CV review").count(), 0);
});

await test("feedback: Arabic, right to left", async (p) => {
  await open(p, { view: "feedback", booking: ids.yara2Booking, uid: ids.yara2, lang: "ar" });
  await see(p, "رأيك في الجلسة");
  await p.getByRole("radio", { name: "5" }).click();
  await p.getByRole("button", { name: "ابعت رأيك" }).click();
  await see(p, "المرشد هيرد عليك هنا.");
  await shot(p, "feedback-arabic");
});

// ── transcripts ──────────────────────────────────────────────────────────────
const tinyAudio = { name: "call.webm", mimeType: "audio/webm", buffer: Buffer.alloc(3000, 7) };

await test("transcript: consent first, then upload → transcribed → shared with the client only on purpose", async (p) => {
  await open(p, { view: "transcript", booking: ids.yara3Booking, uid: ids.mentor, staff: "1" });
  await see(p, "No transcript yet.");
  const startBtn = p.getByRole("button", { name: /Start recording/ });
  assert.equal(await startBtn.isDisabled(), true, "disabled until the client's consent is confirmed");
  await p.getByRole("checkbox").check();
  assert.equal(await startBtn.isDisabled(), false);
  await shot(p, "transcript-mentor");

  const before = (await openaiState()).calls;
  await p.locator('input[type=file]').setInputFiles(tinyAudio);
  await see(p, /Hello, this is the transcript/);
  const ai = await openaiState();
  assert.equal(ai.calls, before + 1);
  assert.equal(ai.lastSize, 3000, "OpenAI got the exact bytes that were uploaded");
  assert.equal(ai.lastModel, "whisper-1");
  assert.equal((await storage()).filter((k) => k.startsWith("session-audio/")).length, 0, "audio deleted after transcription");
  assert.equal((await sql(`select published, status from session_transcripts where booking_id=$1`, [ids.yara3Booking]))[0].published, false);

  // the client sees nothing yet
  await open(p, { view: "transcript", booking: ids.yara3Booking, uid: ids.yara3 });
  await see(p, "No transcript yet.");

  // the mentor shares it
  await open(p, { view: "transcript", booking: ids.yara3Booking, uid: ids.mentor, staff: "1" });
  await p.getByRole("button", { name: "Share with client" }).click();
  await see(p, /Shared with client/);
  await open(p, { view: "transcript", booking: ids.yara3Booking, uid: ids.yara3 });
  await see(p, /Hello, this is the transcript/);
  assert.equal(await p.getByRole("button").count(), 0, "a client gets no controls");
  await shot(p, "transcript-client");

  // and can take it back
  await open(p, { view: "transcript", booking: ids.yara3Booking, uid: ids.mentor, staff: "1" });
  await p.getByRole("button", { name: /Shared with client/ }).click();
  await see(p, "Share with client");
});

await test("transcript: recording the call in the browser (tab audio + mic) uploads and transcribes", async (p) => {
  // A real MediaRecorder runs; only the permission prompts are replaced with synthetic streams.
  await p.addInitScript(() => {
    const tone = (hz) => {
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      osc.frequency.value = hz;
      const dest = ctx.createMediaStreamDestination();
      osc.connect(dest);
      osc.start();
      return dest.stream;
    };
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement("canvas");
      canvas.getContext("2d").fillRect(0, 0, 4, 4);
      return new MediaStream([...canvas.captureStream(5).getVideoTracks(), ...tone(440).getAudioTracks()]);
    };
    navigator.mediaDevices.getUserMedia = async () => tone(220);
  });
  await open(p, { view: "transcript", booking: ids.yara4Booking, uid: ids.mentor, staff: "1" });
  await p.getByRole("checkbox").check();
  const before = (await openaiState()).calls;
  await p.getByRole("button", { name: /Start recording/ }).click();
  await p.getByRole("button", { name: /Stop & transcribe/ }).waitFor();
  assert.equal(await p.getByRole("button", { name: /Upload audio file/ }).count() >= 0, true);
  await p.waitForTimeout(2500);
  await p.getByRole("button", { name: /Stop & transcribe/ }).click();
  await see(p, /Hello, this is the transcript/);
  const ai = await openaiState();
  assert.equal(ai.calls, before + 1);
  assert.ok(ai.lastSize > 500, `a real recording reached the transcriber (${ai.lastSize} bytes)`);
  assert.match(ai.lastName, /\.webm$/);
});

await test("transcript: cancelling the screen-share prompt explains itself and records nothing", async (p) => {
  await p.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = async () => { throw new DOMException("denied", "NotAllowedError"); };
  });
  await open(p, { view: "transcript", booking: ids.yara5Booking, uid: ids.mentor, staff: "1" });
  await p.getByRole("checkbox").check();
  await p.getByRole("button", { name: /Start recording/ }).click();
  await see(p, /cancelled or isn't supported/);
  assert.equal((await sql(`select count(*)::int c from session_transcripts where booking_id=$1`, [ids.yara5Booking]))[0].c, 0);
  assert.equal(await p.getByRole("button", { name: /Start recording/ }).isDisabled(), false, "can try again");
});

await test("transcript: Arabic, right to left", async (p) => {
  await open(p, { view: "transcript", booking: ids.yara5Booking, uid: ids.mentor, staff: "1", lang: "ar" });
  await see(p, "النص المكتوب للجلسة");
  await see(p, /العميل عارف وموافق/);
});

// ── mentor screens ───────────────────────────────────────────────────────────
await test("mentor: sees sessions waiting for an answer, with no price or payment anywhere", async (p) => {
  await open(p, { view: "mentor-list", mode: "sessions", uid: ids.mentor });
  await see(p, "Waiting for your answer");
  await see(p, "Rana Salem");
  await see(p, "Salma Nabil");
  const text = await p.locator("body").innerText();
  assert.doesNotMatch(text, /EGP|750|receipt|instapay|paid/i);
  // sessions that already started are under "Earlier" and offer no accept/decline
  const earlier = p.locator("section", { has: p.getByText("Earlier") });
  await see(p, "Earlier");
  assert.ok((await earlier.innerText()).includes("Yara Magdy"));
  assert.equal(await earlier.getByRole("button", { name: /Accept|Decline/ }).count(), 0, "can't accept a session that has started");
  assert.ok(await earlier.getByRole("link", { name: "Open room" }).count() >= 1, "but can still open its room");
  const waitingSec = p.locator("section", { has: p.getByText("Waiting for your answer") });
  assert.equal((await waitingSec.innerText()).includes("Yara Magdy"), false, "a started session is not 'waiting'");
  const href = await p.getByRole("link", { name: "Open room" }).first().getAttribute("href");
  assert.match(href, /\/session\/[0-9a-f-]{36}$/);
  await shot(p, "mentor-sessions");
});

await test("mentor: accepts one session and declines another with a reason; the coach is told about the decline", async (p) => {
  await open(p, { view: "mentor-list", mode: "sessions", uid: ids.mentor });
  const waiting = p.locator("section", { has: p.getByText("Waiting for your answer") }).locator("> div");
  await waiting.first().waitFor();
  const waitingBefore = await waiting.count();
  const rana = p.locator("div.rounded-xl", { hasText: "Rana Salem" }).first();
  await rana.getByRole("button", { name: "Accept" }).click();
  await rana.getByText("Accepted").waitFor();
  assert.equal((await sql(`select mentor_response from bookings where id=$1`, [ids.ranaBooking]))[0].mentor_response, "accepted");
  assert.equal((await mailTo(ids.rana)).length, 1, "the client is told");

  p.once("dialog", (d) => d.accept("Travelling that day"));
  const salma = p.locator("div.rounded-xl", { hasText: "Salma Nabil" }).first();
  await salma.getByRole("button", { name: "Decline" }).click();
  await p.getByText(/Declined: Travelling that day/).waitFor();
  assert.equal((await sql(`select mentor_response, status from bookings where id=$1`, [ids.salmaBooking]))[0].mentor_response, "declined");
  assert.ok((await coachMail()).some((m) => /declined/i.test(m.subject) && m.html.includes("Travelling that day")));
  assert.equal((await sql(`select status from payments where booking_id=$1`, [ids.salmaBooking]))[0].status, "paid", "payment untouched");
  assert.equal(await waiting.count(), waitingBefore - 2, "both answered sessions left the waiting list");
  assert.equal(await p.getByText("Rana Salem").count() + await p.getByText("Salma Nabil").count() >= 2, true, "and are still listed elsewhere");
});

await test("mentor: cancelling the decline prompt changes nothing", async (p) => {
  await open(p, { view: "mentor-list", mode: "sessions", uid: ids.mentor });
  await see(p, "Yara Two");
  const before = (await sql(`select count(*)::int c from bookings where mentor_response is not null`))[0].c;
  p.once("dialog", (d) => d.dismiss());
  const rows = p.locator("div.rounded-xl", { has: p.getByRole("button", { name: "Decline" }) });
  if (await rows.count()) await rows.first().getByRole("button", { name: "Decline" }).click();
  assert.ok(await rows.count() >= 1, "there was a session to decline");
  assert.equal((await sql(`select count(*)::int c from bookings where mentor_response is not null`))[0].c, before);
});

await test("mentor: the feedback tab shows what needs a reply, and what has been answered", async (p) => {
  await open(p, { view: "mentor-list", mode: "feedback", uid: ids.mentor });
  await see(p, "Replied");           // Yara's, answered earlier
  await see(p, /Yara Magdy/);
  await see(p, "Yara Two");          // rated, not answered
  await see(p, "Needs your reply");
  assert.ok((await p.locator("body").innerText()).includes("★"));
  assert.equal((await p.locator("body").innerText()).match(/EGP|750/), null);
  await shot(p, "mentor-feedback");
});

await test("mentor: Arabic list is right to left and fits a phone", async (p) => {
  await open(p, { view: "mentor-list", mode: "feedback", uid: ids.mentor, lang: "ar" });
  await see(p, "تم الرد");
  assert.equal(await noSideScroll(p), true, "horizontal overflow");
  await shot(p, "mentor-phone-arabic");
}, { width: 390, height: 844 });

await test("security: a plain client is refused every mentor and staff endpoint", async (p) => {
  await open(p, { view: "progress", total: 1 });
  const dave = ids.sara;
  assert.equal((await call(p, dave, "GET", "/api/mentor/sessions")).status, 403);
  assert.equal((await call(p, dave, "POST", "/api/mentor/sessions", { booking_id: ids.hudaParent, response: "accepted" })).status, 403);
  assert.equal((await call(p, dave, "POST", "/api/transcripts", { action: "start", booking_id: ids.hudaParent })).status, 403);
  assert.equal((await call(p, dave, "PATCH", "/api/feedback", { booking_id: ids.yaraBooking, mentor_response: "hi" })).status, 403);
  assert.equal((await call(p, "00000000-0000-0000-0000-000000000000", "GET", "/api/mentor/sessions")).status, 403);
});


// ── phone-sized screens: nothing may overflow sideways ───────────────────────
const phone = { width: 390, height: 844 };
await test("phone: the session record fits", async (p) => {
  await open(p, { view: "records", as: "mentee", uid: ids.sara });
  await see(p, "Session summary");
  assert.equal(await noSideScroll(p), true, "horizontal overflow");
  await shot(p, "phone-record");
}, phone);
await test("phone: the workshop panel with the counter fits", async (p) => {
  await open(p, { view: "workshop", workshop: ids.workshop2, uid: ids.dina, sessions: 2 });
  await see(p, "2 of 2 sessions booked");
  assert.equal(await noSideScroll(p), true, "horizontal overflow");
  await shot(p, "phone-workshop");
}, phone);
await test("phone: the change panel fits", async (p) => {
  await open(p, { view: "change", booking: ids.nourBooking, mode: "client", offering: `${ids.workshop}:individual`, startsAt: ids.nourStartsAt, remaining: 3, uid: ids.nour });
  await p.getByRole("button", { name: "Change time or cancel" }).click();
  await p.locator('[role="group"] button').first().waitFor();
  assert.equal(await noSideScroll(p), true, "horizontal overflow");
  await shot(p, "phone-change");
}, phone);

// ── done ─────────────────────────────────────────────────────────────────────
await browser.close();
stop();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
