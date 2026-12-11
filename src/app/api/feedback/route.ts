import { NextResponse, type NextRequest } from "next/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { slotStartsAtISO, normaliseDate, shortTime } from "@/lib/schedule-dates";
import { sendEmail } from "@/lib/email/resend";
import { logError } from "@/lib/observability/logger";

export const runtime = "nodejs";

async function whoIsAsking() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const admin: any = await createAdminClient();
  const { data: p } = await admin.from("profiles").select("role").eq("id", user.id).maybeSingle();
  return { user, admin, staff: p?.role === "admin" || p?.role === "mentor" };
}

const clip = (v: unknown) => (typeof v === "string" ? v.trim().slice(0, 2000) || null : null);

/** GET ?booking_id= — the client reads their own feedback; staff read any. */
export async function GET(req: NextRequest) {
  const me = await whoIsAsking();
  if (!me) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const id = req.nextUrl.searchParams.get("booking_id");
  if (!id) return NextResponse.json({ error: "bad_request" }, { status: 400 });
  let q = me.admin
    .from("session_feedback")
    .select("rating, helpful, improve, next_goal, mentor_response, loop_closed_at, created_at")
    .eq("booking_id", id);
  if (!me.staff) q = q.eq("client_id", me.user.id);
  const { data } = await q.maybeSingle();
  return NextResponse.json(data ?? null);
}

/** POST — the client rates a session that has started. One submission per session. */
export async function POST(req: NextRequest) {
  const me = await whoIsAsking();
  if (!me) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const b = await req.json().catch(() => ({}));
  const rating = Number(b.rating);
  if (!b.booking_id || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  const { data: booking } = await me.admin
    .from("bookings")
    .select("id, user_id, status, slot:availability_slots(date, start_time)")
    .eq("id", b.booking_id)
    .maybeSingle();
  if (!booking || booking.user_id !== me.user.id) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  if (!["confirmed", "completed"].includes(booking.status)) return NextResponse.json({ error: "not_attended" }, { status: 409 });
  const slot: any = Array.isArray(booking.slot) ? booking.slot[0] : booking.slot;
  if (slot && new Date(slotStartsAtISO(normaliseDate(slot.date), shortTime(slot.start_time))).getTime() > Date.now()) {
    return NextResponse.json({ error: "too_early" }, { status: 409 });
  }

  const { error } = await me.admin.from("session_feedback").insert({
    booking_id: booking.id,
    client_id: me.user.id,
    rating,
    helpful: clip(b.helpful),
    improve: clip(b.improve),
    next_goal: clip(b.next_goal),
  });
  if (error) {
    if ((error as any).code === "23505") return NextResponse.json({ error: "already_sent" }, { status: 409 });
    logError(error, { where: "api/feedback", op: "insert" });
    return NextResponse.json({ error: "save_failed" }, { status: 500 });
  }

  if (process.env.ADMIN_EMAIL && rating <= 2) {
    sendEmail({
      to: process.env.ADMIN_EMAIL,
      subject: `Low session rating (${rating}/5)`,
      html: `<p>Booking ${booking.id} got ${rating}/5. Open the mentor feedback page to respond.</p>`,
    }).catch(() => {});
  }
  return NextResponse.json({ ok: true });
}

/** PATCH (staff) — the mentor answers, which closes the loop and tells the client. */
export async function PATCH(req: NextRequest) {
  const me = await whoIsAsking();
  if (!me) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  if (!me.staff) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const b = await req.json().catch(() => ({}));
  const text = clip(b.mentor_response);
  if (!b.booking_id || !text) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const { data: fb, error } = await me.admin
    .from("session_feedback")
    .update({ mentor_response: text, mentor_id: me.user.id, loop_closed_at: new Date().toISOString() })
    .eq("booking_id", b.booking_id)
    .select("client_id")
    .maybeSingle();
  if (error || !fb) return NextResponse.json({ error: "not_found" }, { status: 404 });

  const { data: client } = await me.admin.from("profiles").select("email, full_name").eq("id", fb.client_id).maybeSingle();
  if (client?.email) {
    sendEmail({
      to: client.email,
      subject: "Your mentor replied to your feedback · مرشدك رد على رأيك",
      html: `<p>${client.full_name ?? ""}</p><p>${text.replace(/</g, "&lt;")}</p>`,
    }).catch(() => {});
  }
  return NextResponse.json({ ok: true });
}
