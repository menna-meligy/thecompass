import { NextResponse, type NextRequest } from "next/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { offeringTitle } from "@/lib/offerings";
import { bookContinuation, continuationStatus } from "@/lib/continuation";
import { asRpc, changeFailure, getBookingContext, slotStartsAt } from "@/lib/booking-changes";
import { sendEmail } from "@/lib/email/resend";
import { continuationConfirmedEmail } from "@/lib/email/templates";
import { logError } from "@/lib/observability/logger";

export const runtime = "nodejs";

async function signedIn() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user;
}

/** Where this client stands in a workshop they paid for: sessions left, booked, waiting. */
export async function GET(req: NextRequest) {
  const workshopId = req.nextUrl.searchParams.get("workshopId");
  if (!workshopId) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const user = await signedIn();
  if (!user) return NextResponse.json({ eligible: false, sessions: [] });

  const status = await continuationStatus(asRpc(await createAdminClient()), user.id, workshopId);
  return NextResponse.json(status);
}

/**
 * Books the next session of a workshop the client already paid for.
 *
 * No payment, no receipt: the first booking carried both. The database does it
 * in one atomic step (check what's left, take the window, confirm), so two taps
 * or two tabs can't take more sessions than the workshop has.
 */
export async function POST(req: NextRequest) {
  try {
    const { slotId, workshopId, locale = "ar" } = await req.json().catch(() => ({}));
    const isAr = locale === "ar";
    const fail = (code: string) => {
      const f = changeFailure(code, isAr);
      return NextResponse.json(f.body, { status: f.status });
    };

    const user = await signedIn();
    if (!user) {
      return NextResponse.json(
        { error: "unauthenticated", message: isAr ? "سجّل دخولك الأول." : "Please sign in first." },
        { status: 401 },
      );
    }
    if (!slotId || !workshopId) return NextResponse.json({ error: "bad_request" }, { status: 400 });

    const db = asRpc(await createAdminClient());
    const result = await bookContinuation(db, user.id, slotId, workshopId);

    if (result.code !== "ok") {
      if (result.code === "error") logError(new Error(result.detail ?? "book_continuation failed"), { where: "api/bookings/continue", op: "book" });
      return fail(result.code === "error" ? "unknown" : result.code);
    }

    // The confirmation mail. Never fatal: the booking is already real.
    let emailSent = false;
    try {
      const ctx = await getBookingContext(db, result.booking_id);
      const startsAt = ctx?.starts_at ?? (await slotStartsAt(db, slotId));
      if (ctx?.email && startsAt) {
        const { subject, html } = continuationConfirmedEmail({
          userName: ctx.full_name || "صديقنا",
          workshopTitle: offeringTitle("group", { title_ar: ctx.title_ar ?? "", title_en: ctx.title_en ?? "" }, true),
          startsAt,
          appUrl: process.env.NEXT_PUBLIC_APP_URL || "",
          sessionNumber: result.number,
          sessionTotal: result.total,
        });
        emailSent = (await sendEmail({ to: ctx.email, subject, html })).delivered;
      }
    } catch (e) {
      logError(e, { where: "api/bookings/continue", op: "mail" });
    }

    return NextResponse.json({
      success: true,
      booking: { id: result.booking_id },
      session_number: result.number,
      session_total: result.total,
      remaining: result.total - (await continuationStatus(db, user.id, workshopId)).used,
      email_sent: emailSent,
    });
  } catch (err) {
    logError(err, { where: "api/bookings/continue", op: "run" });
    return NextResponse.json({ error: "error" }, { status: 500 });
  }
}
