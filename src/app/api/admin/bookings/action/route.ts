import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/admin-guard";
import { sendEmail } from "@/lib/email/resend";
import { bookingApprovedEmail, receiptRejectedEmail } from "@/lib/email/templates";
import { continuationStatus } from "@/lib/continuation";
import { asRpc, changeFailure, getBookingContext, sendMentorCancelMail, titleOf } from "@/lib/booking-changes";
import { offeringTitle, isOfferingType } from "@/lib/offerings";
import { slotStartsAtISO } from "@/lib/schedule-dates";
import { logError } from "@/lib/observability/logger";

export const runtime = "nodejs";

type Action = "confirm" | "reject" | "cancel" | "attended";

/**
 * Every admin decision on a booking goes through here.
 *
 * It runs with the service role, so it can't silently no-op the way the old
 * browser-side `supabase.from("bookings").update(...)` calls did when RLS
 * refused the write — and it's the only place that gives a slot back when a
 * booking dies, so availability can't drift away from reality.
 */
export async function POST(request: NextRequest) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const { admin, userId } = guard;

  const { booking_id: bookingId, action, notes } = await request.json().catch(() => ({}));

  if (!bookingId || !["confirm", "reject", "cancel", "attended"].includes(action)) {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  // The coach refusing a receipt or cancelling a booking: one atomic database
  // step (free the slot, settle the payment, leave an audit row), then tell the
  // client. Silence here used to leave a client with a session that simply
  // vanished from their dashboard.
  if (action === "reject" || action === "cancel") {
    const db = asRpc(admin);
    const ctx = await getBookingContext(db, bookingId); // read before the slot is released
    if (!ctx) return NextResponse.json({ error: "not_found" }, { status: 404 });

    const { data: code } = await db.rpc("mentor_cancel_booking", {
      p_booking: bookingId,
      p_actor: userId,
      p_action: action,
      p_notes: notes ?? null,
    });
    if (code !== "ok") {
      const f = changeFailure(String(code), false);
      return NextResponse.json(f.body, { status: f.status });
    }

    let email: { delivered: boolean } = { delivered: false };
    if (action === "cancel") {
      const sent = await sendMentorCancelMail(ctx);
      email = { delivered: sent.client };
    } else if (ctx.email) {
      const { subject, html } = receiptRejectedEmail({
        userName: ctx.full_name || "صديقنا",
        workshopTitle: titleOf(ctx),
        reason: notes ?? null,
        appUrl: process.env.NEXT_PUBLIC_APP_URL || "",
      });
      email = { delivered: (await sendEmail({ to: ctx.email, subject, html })).delivered };
    }
    return NextResponse.json({ ok: true, status: "cancelled", released: true, email });
  }

  const { data: booking } = await admin
    .from("bookings")
    .select(
      `id, status, user_id, offering_type, workshop_id, slot_reserved_at,
       user:profiles(email, full_name),
       workshop:workshops(title_ar, title_en),
       slot:availability_slots(date, start_time),
       payment:payments(id, status, proof_url, created_at)`,
    )
    .eq("id", bookingId)
    .maybeSingle();

  if (!booking) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  const payments = Array.isArray((booking as any).payment) ? (booking as any).payment : [];
  const payment = [...payments].sort(
    (a, z) => new Date(z.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime(),
  )[0];

  const now = new Date().toISOString();

  if (action === "confirm") {
    if (!payment?.proof_url) {
      return NextResponse.json(
        {
          error: "no_receipt",
          message: "This client hasn't uploaded a receipt yet, so there's nothing to approve.",
        },
        { status: 409 },
      );
    }

    await admin
      .from("payments")
      .update({
        status: "paid",
        admin_approved: true,
        approved_at: now,
        approved_by: userId,
        receipt_validation_status: "approved",
        ...(notes ? { admin_approval_notes_ar: notes, admin_approval_notes_en: notes } : {}),
      })
      .eq("id", payment.id);

    const { error } = await admin
      .from("bookings")
      .update({ status: "confirmed" })
      .eq("id", bookingId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    // The seat is already held from the receipt upload; make sure of it anyway.
    await (admin as any).rpc("reserve_slot_for_booking", { p_booking: bookingId, p_hold_minutes: null });

    // Welcome the client the moment their seat is real. Sent from here rather
    // than the browser so it can't be lost to a closed tab, and never fatal —
    // a bounced email must not make the coach think the approval failed.
    const mail = await sendApprovalEmail(admin, booking as any);

    // Tell the coach if the client was NOT emailed. Swallowing this let her
    // believe every confirmation had gone out when Resend was refusing all of
    // them, and the client heard nothing.
    return NextResponse.json({ ok: true, status: "confirmed", email: mail });
  }

  if (action === "attended") {
    const { error } = await admin
      .from("bookings")
      .update({ status: "attended" })
      .eq("id", bookingId);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true, status: "attended" });
  }

  // Unreachable for reject/cancel (handled above); keeps the compiler honest.
  return NextResponse.json({ error: "bad_request" }, { status: 400 });
}

async function sendApprovalEmail(
  admin: any,
  b: any,
): Promise<{ ok: boolean; delivered: boolean; skipped?: boolean; error?: string }> {
  try {
    const email = b?.user?.email;
    if (!email || !b?.slot?.date || !b?.slot?.start_time) {
      return { ok: false, delivered: false, error: "no_recipient" };
    }

    // "your first session" only if this is their first confirmed booking.
    const { count } = await admin
      .from("bookings")
      .select("id", { count: "exact", head: true })
      .eq("user_id", b.user_id)
      .in("status", ["confirmed", "attended", "completed"]);

    // A full-workshop buyer has more sessions already paid for: say so, and link to
    // where they pick them.
    let remainingSessions = 0;
    let bookRemainingUrl = "";
    if (b.offering_type === "group" && b.workshop_id) {
      const st = await continuationStatus(asRpc(admin), b.user_id, b.workshop_id);
      remainingSessions = st.eligible ? st.total - st.used : 0;
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || "";
      bookRemainingUrl = `${appUrl}/ar/workshops/${b.workshop_id}`;
    }

    const { subject, html } = bookingApprovedEmail({
      userName: b.user?.full_name || "صديقنا",
      workshopTitle: offeringTitle(
        isOfferingType(b.offering_type) ? b.offering_type : "career",
        b.workshop,
        true,
      ),
      startsAt: slotStartsAtISO(b.slot.date, b.slot.start_time),
      appUrl: process.env.NEXT_PUBLIC_APP_URL || "",
      isFirst: (count ?? 1) <= 1,
      remainingSessions,
      bookRemainingUrl,
    });
    return await sendEmail({ to: email, subject, html });
  } catch (e) {
    logError(e, { where: "api/admin/bookings/action", op: "sendApprovalEmail" });
    return { ok: false, delivered: false, error: e instanceof Error ? e.message : "send_failed" };
  }
}
