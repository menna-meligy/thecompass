/**
 * A booking whose client has already paid and is waiting on the coach.
 *
 * The payment cron cancels pending bookings once their 24-hour payment window
 * passes. That window is for clients who haven't paid. A client who uploaded a
 * receipt at hour 23 and is waiting for the coach to look at it has done their
 * part, and must not lose the appointment because the coach was slow.
 */

interface PaymentLike {
  status?: string | null;
}

export interface ReviewState {
  /** A permanent hold: set when a receipt is accepted, cleared if it lapses. */
  slot_reserved_at?: string | null;
  hold_expires_at?: string | null;
  /** PostgREST gives an object or an array depending on the relationship. */
  payment?: PaymentLike | PaymentLike[] | null;
}

export function isAwaitingReview(b: ReviewState): boolean {
  const payments = Array.isArray(b.payment) ? b.payment : b.payment ? [b.payment] : [];
  if (payments.some((p) => p.status === "pending_verification" || p.status === "paid")) return true;
  // Holding the slot with no expiry means a receipt was accepted for it.
  return !!b.slot_reserved_at && !b.hold_expires_at;
}
