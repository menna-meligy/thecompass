import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/admin-guard";
import {
  CLIENT_CHANGE_LIMIT,
  asRpc,
  changeFailure,
  getBookingContext,
  sendRescheduleMails,
  slotStartsAt,
} from "@/lib/booking-changes";

export const runtime = "nodejs";

/**
 * The mentor moves any live booking to any open window, and the client is told.
 * Not limited, not held to the 24-hour notice, and not counted against the
 * client's own 3 changes.
 */
export async function POST(req: NextRequest) {
  const guard = await requireAdmin();
  if (!guard.ok) return guard.response;
  const db = asRpc(guard.admin);

  const { booking_id: bookingId, new_slot_id: newSlotId } = await req.json().catch(() => ({}));
  if (!bookingId || !newSlotId) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const fail = (code: string) => {
    const f = changeFailure(code, false);
    return NextResponse.json(f.body, { status: f.status });
  };

  const ctx = await getBookingContext(db, bookingId);
  if (!ctx) return fail("no_booking");

  const { data: result } = await db.rpc("reschedule_booking", {
    p_booking: bookingId,
    p_new_slot: newSlotId,
    p_actor: guard.userId,
    p_is_mentor: true,
    p_limit: CLIENT_CHANGE_LIMIT,
  });
  if (result !== "ok") return fail(String(result));

  const newStartsAt = (await slotStartsAt(db, newSlotId)) ?? "";
  const mail = await sendRescheduleMails(ctx, ctx.starts_at ?? "", newStartsAt, true);
  return NextResponse.json({ ok: true, starts_at: newStartsAt, client_emailed: mail.client });
}
