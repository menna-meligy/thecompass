import { createHmac } from "crypto";

/**
 * One unguessable Jitsi room per booking. The name is an HMAC of the booking id,
 * so knowing a booking id (or seeing the name pattern) never lets a stranger
 * derive someone else's room; access is also gated by the session page itself.
 */
export function roomNameFor(bookingId: string): string | null {
  const secret = process.env.JITSI_ROOM_SECRET || process.env.CRON_SECRET;
  if (!secret) return null;
  return "albosla-" + createHmac("sha256", secret).update(bookingId).digest("hex").slice(0, 24);
}

export const JITSI_DOMAIN = process.env.NEXT_PUBLIC_JITSI_DOMAIN || "meet.jit.si";
