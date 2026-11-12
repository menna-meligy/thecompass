import { NextResponse, type NextRequest } from "next/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { sendEmail } from "@/lib/email/resend";
import { menteeActivityEmail, sessionActivityEmail } from "@/lib/email/templates";
import { logError } from "@/lib/observability/logger";
import { getBookingContext, titleOf, type RpcClient } from "@/lib/booking-changes";
import {
  MAX_BODY_CHARS,
  checkUploads,
  displayFileName,
  recordFailure,
  safeFileName,
  type AuthorRole,
  type EntryKind,
  type SessionRecord,
} from "@/lib/session-records";

/**
 * The session record API: what a client and their mentor share on each session.
 *
 * Authentication happens here; every rule (who may write what, drafts, replies,
 * limits) is enforced by the database functions, so a hand-made request can't
 * get past them. The browser never sees a storage path, only short-lived
 * signed links.
 */
export const runtime = "nodejs";

const BUCKET = "session-files";
const LINK_SECONDS = 60 * 60;
const KINDS = new Set<EntryKind>(["summary", "assignment", "note", "reply"]);

type Admin = RpcClient & {
  storage: {
    from: (b: string) => {
      upload: (p: string, body: Buffer, o: { contentType: string; upsert: boolean }) => PromiseLike<{ error: unknown }>;
      remove: (paths: string[]) => PromiseLike<unknown>;
      createSignedUrls: (paths: string[], s: number) => PromiseLike<{ data: { path: string | null; signedUrl: string }[] | null }>;
    };
  };
  from: (t: string) => any;
};

async function whoIsAsking() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const admin = (await createAdminClient()) as unknown as Admin;
  const { data: profile } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
  return { user, admin, isAdmin: (profile as { role?: string } | null)?.role === "admin" };
}

const unauthenticated = () => NextResponse.json({ error: "unauthenticated" }, { status: 401 });
const origin = () => process.env.NEXT_PUBLIC_APP_URL || "";

// ── read the record ───────────────────────────────────────────────────────
export async function GET(req: NextRequest) {
  const me = await whoIsAsking();
  if (!me) return unauthenticated();

  // A client reads their own record. A mentor may ask for any client's.
  const wanted = req.nextUrl.searchParams.get("user_id");
  const forSelf = !wanted || wanted === me.user.id;
  if (!forSelf && !me.isAdmin) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const role: AuthorRole = forSelf ? "mentee" : "mentor";
  const target = forSelf ? me.user.id : (wanted as string);

  const { data, error } = await me.admin.rpc("session_record_list", {
    p_user: target,
    p_viewer: me.user.id,
    p_role: role,
  });
  if (error || !data) {
    logError(error ?? new Error("session_record_list returned nothing"), { where: "api/session-records", op: "list" });
    return NextResponse.json({ error: "load_failed" }, { status: 500 });
  }
  if (data.code !== "ok") return NextResponse.json({ error: data.code }, { status: 403 });

  // Files arrive with their storage path; sign them in one batch, then drop the path.
  type RawFile = { path?: string | null; url?: string | null } & Record<string, unknown>;
  const sessions = data.sessions as (Omit<SessionRecord, "entries"> & {
    entries: (Record<string, unknown> & { files: RawFile[] })[];
  })[];

  const paths = sessions.flatMap((s) =>
    s.entries.flatMap((e) => e.files.map((f) => f.path).filter((p): p is string => !!p)),
  );
  const urls = new Map<string, string>();
  if (paths.length) {
    const { data: signed } = await me.admin.storage.from(BUCKET).createSignedUrls(paths, LINK_SECONDS);
    for (const s of signed ?? []) if (s.path && s.signedUrl) urls.set(s.path, s.signedUrl);
  }
  for (const s of sessions) {
    for (const e of s.entries) {
      e.files = e.files.map(({ path, ...rest }) => ({ ...rest, url: (path && urls.get(path)) || null }));
    }
  }

  return NextResponse.json({ viewer_role: role, sessions });
}

// ── add an entry ──────────────────────────────────────────────────────────
export async function POST(req: NextRequest) {
  const me = await whoIsAsking();
  if (!me) return unauthenticated();

  const form = await req.formData().catch(() => null);
  if (!form) return NextResponse.json(recordFailure("bad_request", true).body, { status: 400 });

  const bookingId = String(form.get("booking_id") ?? "");
  const kind = String(form.get("kind") ?? "") as EntryKind;
  const body = String(form.get("body") ?? "");
  const parentId = (form.get("parent_id") as string) || null;
  const dueDate = (form.get("due_date") as string) || null;
  const publish = form.get("publish") !== "false";
  const isAr = form.get("locale") !== "en";
  const fail = (code: string) => {
    const f = recordFailure(code, isAr);
    return NextResponse.json(f.body, { status: f.status });
  };

  if (!bookingId || !KINDS.has(kind)) return fail("bad_request");
  if (body.length > MAX_BODY_CHARS * 2) return fail("too_long");

  const ctx = await getBookingContext(me.admin, bookingId);
  if (!ctx) return fail("no_booking");

  // Whoever the session belongs to speaks as the client; any other admin as the mentor.
  const role: AuthorRole | null = ctx.user_id === me.user.id ? "mentee" : me.isAdmin ? "mentor" : null;
  if (!role) return fail("forbidden");

  const uploads = form.getAll("files").filter((f): f is File => typeof f !== "string" && f.size > 0);
  const problem = checkUploads(uploads.map((f) => ({ name: f.name, type: f.type, size: f.size })));
  if (problem) return fail(problem);

  // Store the files first; the database then either keeps all of them with the
  // entry or refuses the entry, in which case they are removed again.
  const stored: { path: string; name: string; content_type: string; size_bytes: number }[] = [];
  const bucket = me.admin.storage.from(BUCKET);
  const cleanup = () => (stored.length ? bucket.remove(stored.map((s) => s.path)) : Promise.resolve());

  for (const f of uploads) {
    const path = `sessions/${bookingId}/${crypto.randomUUID()}-${safeFileName(f.name)}`;
    const { error } = await bucket.upload(path, Buffer.from(await f.arrayBuffer()), {
      contentType: f.type,
      upsert: false,
    });
    if (error) {
      logError(error, { where: "api/session-records", op: "upload" });
      await cleanup();
      return fail("upload_failed");
    }
    stored.push({ path, name: displayFileName(f.name), content_type: f.type, size_bytes: f.size });
  }

  const { data, error } = await me.admin.rpc("session_entry_create", {
    p_booking: bookingId,
    p_actor: me.user.id,
    p_role: role,
    p_kind: kind,
    p_body: body,
    p_parent: parentId,
    p_due: dueDate,
    p_publish: publish,
    p_files: stored,
  });
  if (error || !data) {
    logError(error ?? new Error("session_entry_create returned nothing"), { where: "api/session-records", op: "create" });
    await cleanup();
    return fail("error");
  }
  if (data.code !== "ok") {
    await cleanup();
    return fail(data.code);
  }

  const mail = data.published ? await notify(me.admin, data.id as string) : { sent: false };
  return NextResponse.json({ ok: true, id: data.id, published: data.published, email_sent: mail.sent });
}

// ── edit / publish your own entry ─────────────────────────────────────────
export async function PATCH(req: NextRequest) {
  const me = await whoIsAsking();
  if (!me) return unauthenticated();
  const b = await req.json().catch(() => ({}));
  const isAr = b.locale !== "en";
  const fail = (code: string) => {
    const f = recordFailure(code, isAr);
    return NextResponse.json(f.body, { status: f.status });
  };
  if (!b.entry_id || typeof b.entry_id !== "string") return fail("bad_request");

  // The database checks the author, so try the roles this person can hold.
  const roles: AuthorRole[] = me.isAdmin ? ["mentor", "mentee"] : ["mentee"];
  let result: { code: string; published_now?: boolean } = { code: "forbidden" };
  for (const role of roles) {
    const { data } = await me.admin.rpc("session_entry_update", {
      p_entry: b.entry_id,
      p_actor: me.user.id,
      p_role: role,
      p_body: typeof b.body === "string" ? b.body : null,
      p_due: b.due_date ?? null,
      p_publish: typeof b.publish === "boolean" ? b.publish : null,
    });
    result = data ?? { code: "error" };
    if (result.code !== "forbidden") break;
  }
  if (result.code !== "ok") return fail(result.code);

  const mail = result.published_now ? await notify(me.admin, b.entry_id) : { sent: false };
  return NextResponse.json({ ok: true, published_now: !!result.published_now, email_sent: mail.sent });
}

// ── delete an entry, or one file of it ────────────────────────────────────
export async function DELETE(req: NextRequest) {
  const me = await whoIsAsking();
  if (!me) return unauthenticated();
  const entryId = req.nextUrl.searchParams.get("entry_id");
  const fileId = req.nextUrl.searchParams.get("file_id");
  const isAr = req.nextUrl.searchParams.get("locale") !== "en";
  const fail = (code: string) => {
    const f = recordFailure(code, isAr);
    return NextResponse.json(f.body, { status: f.status });
  };
  if (!entryId === !fileId) return fail("bad_request"); // exactly one of them

  const roles: AuthorRole[] = me.isAdmin ? ["mentor", "mentee"] : ["mentee"];
  let result: { code: string; paths?: string[]; path?: string } = { code: "forbidden" };
  for (const role of roles) {
    const { data } = entryId
      ? await me.admin.rpc("session_entry_delete", { p_entry: entryId, p_actor: me.user.id, p_role: role })
      : await me.admin.rpc("session_file_delete", { p_file: fileId, p_actor: me.user.id, p_role: role });
    result = data ?? { code: "error" };
    if (result.code !== "forbidden") break;
  }
  if (result.code !== "ok") return fail(result.code);

  const gone = result.paths ?? (result.path ? [result.path] : []);
  if (gone.length) await me.admin.storage.from(BUCKET).remove(gone);
  return NextResponse.json({ ok: true });
}

// ── tell the other side ───────────────────────────────────────────────────
/** Mentor posts → email the client. Client posts → email the mentor. Never throws. */
async function notify(admin: Admin, entryId: string): Promise<{ sent: boolean }> {
  try {
    const { data: c } = await admin.rpc("session_entry_context", { p_entry: entryId });
    if (!c) return { sent: false };
    const workshopTitle = titleOf({ offering_type: c.offering_type, title_ar: c.title_ar, title_en: c.title_en });

    if (c.author_role === "mentor") {
      if (!c.client_email) return { sent: false };
      const { subject, html } = sessionActivityEmail({
        userName: c.client_name || "صديقنا",
        workshopTitle,
        kind: c.kind,
        excerpt: c.body || "",
        hasFiles: Number(c.file_count) > 0,
        dueDate: c.due_date ?? null,
        link: `${origin()}/ar/dashboard/roadmap?tab=sessions&session=${c.booking_id}`,
      });
      return { sent: (await sendEmail({ to: c.client_email, subject, html })).delivered };
    }

    const to = process.env.ADMIN_EMAIL;
    if (!to) return { sent: false };
    const { subject, html } = menteeActivityEmail({
      clientName: c.client_name || c.client_email || "عميل",
      workshopTitle,
      kind: c.kind === "reply" ? "reply" : "note",
      parentKind: c.parent_kind,
      excerpt: c.body || "",
      fileCount: Number(c.file_count),
      link: `${origin()}/ar/admin/clients/${c.user_id}?tab=sessions&session=${c.booking_id}`,
    });
    return { sent: (await sendEmail({ to, subject, html })).delivered };
  } catch (e) {
    logError(e, { where: "api/session-records", op: "notify" });
    return { sent: false };
  }
}
