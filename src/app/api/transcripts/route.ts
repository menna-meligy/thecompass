import { NextResponse, type NextRequest } from "next/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { logError } from "@/lib/observability/logger";

export const runtime = "nodejs";
export const maxDuration = 300;

const BUCKET = "session-audio";
/** OpenAI's transcription endpoint rejects files over 25MB. */
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const EXTS = new Set(["webm", "mp3", "m4a", "wav", "ogg", "mp4", "mpeg"]);

async function whoIsAsking() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const admin: any = await createAdminClient();
  const { data: p } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
  return { user, admin, staff: p?.role === "admin" || p?.role === "mentor" };
}

/** GET ?booking_id= — staff see every transcript; a client only the published ones. */
export async function GET(req: NextRequest) {
  const me = await whoIsAsking();
  if (!me) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const bookingId = req.nextUrl.searchParams.get("booking_id");
  if (!bookingId) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  if (!me.staff) {
    const { data: b } = await me.admin.from("bookings").select("user_id").eq("id", bookingId).maybeSingle();
    if (!b || b.user_id !== me.user.id) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }
  let q = me.admin
    .from("session_transcripts")
    .select("id, status, language, body, error, published, created_at")
    .eq("booking_id", bookingId)
    .order("created_at", { ascending: false });
  if (!me.staff) q = q.eq("published", true).eq("status", "ready");
  const { data, error } = await q;
  if (error) return NextResponse.json({ error: "load_failed" }, { status: 500 });
  return NextResponse.json(data ?? []);
}

/**
 * POST (staff only)
 *  { action: "start", booking_id, ext }  → row + signed upload URL for the browser
 *  { action: "process", id }             → transcribe the uploaded audio, then delete it
 *  { action: "publish", id, published }  → share / hide the transcript from the client
 */
export async function POST(req: NextRequest) {
  const me = await whoIsAsking();
  if (!me) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  if (!me.staff) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const b = await req.json().catch(() => ({}));

  if (b.action === "start") {
    const ext = EXTS.has(b.ext) ? b.ext : "webm";
    const { data: booking } = await me.admin.from("bookings").select("id").eq("id", b.booking_id).maybeSingle();
    if (!booking) return NextResponse.json({ error: "not_found" }, { status: 404 });
    const path = `${b.booking_id}/${crypto.randomUUID()}.${ext}`;
    const { data: up, error: upErr } = await me.admin.storage.from(BUCKET).createSignedUploadUrl(path);
    if (upErr || !up) {
      logError(upErr, { where: "api/transcripts", op: "signed-upload" });
      return NextResponse.json({ error: "storage_unavailable" }, { status: 500 });
    }
    const { data: row, error } = await me.admin
      .from("session_transcripts")
      .insert({ booking_id: b.booking_id, status: "processing", audio_path: path, created_by: me.user.id })
      .select("id")
      .single();
    if (error) return NextResponse.json({ error: "save_failed" }, { status: 500 });
    return NextResponse.json({ id: row.id, path, token: up.token });
  }

  if (b.action === "publish") {
    const { error } = await me.admin
      .from("session_transcripts")
      .update({ published: b.published === true })
      .eq("id", b.id)
      .eq("status", "ready");
    return error ? NextResponse.json({ error: "save_failed" }, { status: 500 }) : NextResponse.json({ ok: true });
  }

  if (b.action === "process") {
    const key = process.env.OPENAI_API_KEY;
    const { data: row } = await me.admin
      .from("session_transcripts").select("id, audio_path, status").eq("id", b.id).maybeSingle();
    if (!row || !row.audio_path) return NextResponse.json({ error: "not_found" }, { status: 404 });

    const fail = async (code: string) => {
      await me.admin.from("session_transcripts").update({ status: "failed", error: code }).eq("id", row.id);
      return NextResponse.json({ error: code }, { status: code === "no_key" ? 503 : 502 });
    };
    if (!key || key.startsWith("your_")) return fail("no_key");

    const { data: file, error: dlErr } = await me.admin.storage.from(BUCKET).download(row.audio_path);
    if (dlErr || !file) return fail("audio_missing");
    if (file.size > MAX_AUDIO_BYTES) {
      await me.admin.storage.from(BUCKET).remove([row.audio_path]);
      return fail("audio_too_large");
    }

    try {
      const form = new FormData();
      form.append("file", file, row.audio_path.split("/").pop());
      form.append("model", process.env.OPENAI_TRANSCRIBE_MODEL || "whisper-1");
      form.append("response_format", "verbose_json");
      const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${key}` },
        body: form,
      });
      if (!res.ok) {
        logError(new Error(`transcription ${res.status}`), { where: "api/transcripts", op: "whisper" });
        return fail("transcription_failed");
      }
      const out = await res.json();
      await me.admin
        .from("session_transcripts")
        .update({ status: "ready", body: String(out.text ?? "").trim(), language: out.language ?? null, audio_path: null, error: null })
        .eq("id", row.id);
      await me.admin.storage.from(BUCKET).remove([row.audio_path]); // audio is never kept
      return NextResponse.json({ ok: true });
    } catch (e) {
      logError(e, { where: "api/transcripts", op: "process" });
      return fail("transcription_failed");
    }
  }

  return NextResponse.json({ error: "bad_request" }, { status: 400 });
}
