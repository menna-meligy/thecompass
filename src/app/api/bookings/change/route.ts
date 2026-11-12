import { NextResponse, type NextRequest } from "next/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import {
  CLIENT_CHANGE_LIMIT,
  asRpc,
  changeFailure,
  changesLeft,
  changesUsed,
  getBookingContext,
  sendClientCancelMails,
  sendRescheduleMails,
  slotStartsAt,
} from "@/lib/booking-changes";

export const runtime = "nodejs";

async function signedIn() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  return user;
}

/** How many edits/cancellations this client has left. */
export async function GET() {
  const user = await signedIn();
  if (!user) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  const db = asRpc(await createAdminClient());
  const used = await changesUsed(db, user.id);
  return NextResponse.json({ used, limit: CLIENT_CHANGE_LIMIT, remaining: changesLeft(used) });
}

/**
 * A client moves or cancels one of their own sessions.
 * The limit, the 24-hour notice, ownership and "only onto an open time" all run
 * inside the database functions, so this route can't be talked around.
 */
export async function POST(req: NextRequest) {
  try {
    const { booking_id: bookingId, action, new_slot_id: newSlotId, locale = "ar" } = await req
      .json()
      .catch(() => ({}));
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
    if (!bookingId || (action !== "reschedule" && action !== "cancel")) {
      return NextResponse.json({ error: "bad_request" }, { status: 400 });
    }
    if (action === "reschedule" && !newSlotId) {
      return NextResponse.json({ error: "bad_request" }, { status: 400 });
    }

    const db = asRpc(await createAdminClient());

    // Read what the booking looks like before it changes: the mails need it.
    const ctx = await getBookingContext(db, bookingId);
    if (!ctx) return fail("no_booking");
    if (ctx.user_id !== user.id) return fail("forbidden");

    if (action === "reschedule") {
      const { data: result } = await db.rpc("reschedule_booking", {
        p_booking: bookingId,
        p_new_slot: newSlotId,
        p_actor: user.id,
        p_is_mentor: false,
        p_limit: CLIENT_CHANGE_LIMIT,
      });
      if (result !== "ok") return fail(String(result));

      const newStartsAt = (await slotStartsAt(db, newSlotId)) ?? "";
      const mail = await sendRescheduleMails(ctx, ctx.starts_at ?? "", newStartsAt, false);
      return NextResponse.json({
        ok: true,
        starts_at: newStartsAt,
        remaining: changesLeft(await changesUsed(db, user.id)),
        email_sent: mail.client,
      });
    }

    const { data: result } = await db.rpc("client_cancel_booking", {
      p_booking: bookingId,
      p_actor: user.id,
      p_limit: CLIENT_CHANGE_LIMIT,
    });
    if (result !== "ok") return fail(String(result));

    const remaining = changesLeft(await changesUsed(db, user.id));
    const mail = await sendClientCancelMails(ctx, remaining);
    return NextResponse.json({ ok: true, cancelled: true, remaining, email_sent: mail.client });
  } catch (err) {
    console.error("BOOKING_CHANGE_ERROR:", err);
    return NextResponse.json({ error: "error" }, { status: 500 });
  }
}
