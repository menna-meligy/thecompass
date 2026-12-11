import { NextResponse, type NextRequest } from "next/server";
import { requireStaff } from "@/lib/admin-guard";
import { normaliseDate, shortTime, slotStartsAtISO } from "@/lib/schedule-dates";
import { offeringTitle, isOfferingType } from "@/lib/offerings";
import { sendEmail } from "@/lib/email/resend";
import { logError } from "@/lib/observability/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The mentor's view of sessions. The select list is explicit and contains NO
 * payment table, price or receipt column: a mentor's API can't leak what it
 * never reads.
 */
export async function GET() {
  const g = await requireStaff();
  if (!g.ok) return g.response;

  const { data, error } = await g.admin
    .from("bookings")
    .select(
      `id, user_id, status, created_at, offering_type, workshop_id, google_meet_link,
       mentor_response, mentor_response_note,
       user:profiles(full_name, email),
       workshop:workshops(title_ar, title_en),
       slot:availability_slots(date, start_time, end_time),
       feedback:session_feedback(rating, helpful, improve, next_goal, mentor_response, loop_closed_at),
       transcripts:session_transcripts(id, status, published)`,
    )
    .in("status", ["confirmed", "completed"])
    .order("created_at", { ascending: false })
    .limit(300);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const one = <T,>(v: T | T[] | null): T | null => (Array.isArray(v) ? v[0] ?? null : v);

  const sessions = (data ?? [])
    .map((b: any) => {
      const slot = one<any>(b.slot);
      const date = slot ? normaliseDate(slot.date) : null;
      const start = slot ? shortTime(slot.start_time) : null;
      const workshop = one<any>(b.workshop);
      const user = one<any>(b.user);
      return {
        id: b.id,
        status: b.status,
        mentor_response: b.mentor_response ?? null,
        mentor_response_note: b.mentor_response_note ?? null,
        client_name: user?.full_name ?? null,
        title_ar: workshop?.title_ar ?? (isOfferingType(b.offering_type) ? offeringTitle(b.offering_type, null, true) : null),
        title_en: workshop?.title_en ?? (isOfferingType(b.offering_type) ? offeringTitle(b.offering_type, null, false) : null),
        date,
        start_time: start,
        end_time: slot ? shortTime(slot.end_time) : null,
        starts_at: date && start ? slotStartsAtISO(date, start) : null,
        feedback: one<any>(b.feedback),
        transcript: (b.transcripts ?? [])[0] ?? null,
      };
    })
    .sort((a: any, z: any) => (z.starts_at ?? "").localeCompare(a.starts_at ?? ""));

  return NextResponse.json(sessions);
}

/** Accept or decline a session. Declining tells the coach (admin) to sort out the client. */
export async function POST(req: NextRequest) {
  const g = await requireStaff();
  if (!g.ok) return g.response;
  const { booking_id: id, response, note } = await req.json().catch(() => ({}));
  if (!id || !["accepted", "declined"].includes(response)) {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  const cleanNote = typeof note === "string" ? note.trim().slice(0, 500) || null : null;

  const { data: b } = await g.admin
    .from("bookings")
    .select("id, status, user:profiles(full_name, email)")
    .eq("id", id)
    .maybeSingle();
  if (!b || b.status !== "confirmed") return NextResponse.json({ error: "not_confirmed" }, { status: 409 });

  const { error } = await g.admin
    .from("bookings")
    .update({
      mentor_response: response,
      mentor_response_at: new Date().toISOString(),
      mentor_response_note: cleanNote,
      mentor_response_by: g.userId,
    })
    .eq("id", id);
  if (error) {
    logError(error, { where: "api/mentor/sessions", op: "respond" });
    return NextResponse.json({ error: "save_failed" }, { status: 500 });
  }

  // Best effort emails: never fail the response because mail is down.
  const user: any = Array.isArray(b.user) ? b.user[0] : b.user;
  try {
    if (response === "accepted" && user?.email) {
      await sendEmail({
        to: user.email,
        subject: "Your session is confirmed by your mentor · مرشدك أكد جلستك",
        html: `<p>${user.full_name ?? ""}</p><p>Your mentor accepted your session. · مرشدك وافق على جلستك.</p>`,
      });
    }
    if (response === "declined" && process.env.ADMIN_EMAIL) {
      await sendEmail({
        to: process.env.ADMIN_EMAIL,
        subject: "Mentor declined a session",
        html: `<p>Booking ${id} (${user?.full_name ?? "client"}) was declined.</p><p>${cleanNote ?? ""}</p><p>Please reschedule or refund.</p>`,
      });
    }
  } catch (e) {
    logError(e, { where: "api/mentor/sessions", op: "email" });
  }
  return NextResponse.json({ ok: true });
}
