/**
 * Continuation sessions.
 *
 * A client who bought the full workshop (the "group" offering) paid once for
 * every session in it. The first booking carries the receipt; each later one is
 * a continuation of it, so they pick a time and nothing else. The counting and
 * booking rules live in Postgres (`continuation_status`, `book_continuation`);
 * this file is the typed way to ask.
 */
import type { RpcClient } from "@/lib/booking-changes";

export interface BundleSession {
  booking_id: string;
  /** Position in time order: 1 is the earliest. */
  number: number;
  status: string;
  /** The paid first booking. */
  is_parent: boolean;
  starts_at: string | null;
  date: string | null;
  start_time: string | null;
  end_time: string | null;
}

export interface ContinuationStatus {
  /** They can book another session of this workshop without paying. */
  eligible: boolean;
  parent_id: string | null;
  total: number;
  /** Sessions booked so far, the first one included. */
  used: number;
  /** The number the next session would be, when eligible. */
  next_number: number | null;
  /** Every session is booked. */
  bundle_complete: boolean;
  /** Paid and waiting for the coach to confirm the receipt. */
  awaiting_approval: boolean;
  sessions: BundleSession[];
}

const NONE: ContinuationStatus = {
  eligible: false,
  parent_id: null,
  total: 0,
  used: 0,
  next_number: null,
  bundle_complete: false,
  awaiting_approval: false,
  sessions: [],
};

export async function continuationStatus(
  db: RpcClient,
  userId: string,
  workshopId: string,
): Promise<ContinuationStatus> {
  const { data } = await db.rpc("continuation_status", { p_user: userId, p_workshop: workshopId });
  return data ? { ...NONE, ...(data as ContinuationStatus) } : NONE;
}

export type BookContinuationResult =
  | { code: "ok"; booking_id: string; number: number; total: number }
  | { code: "not_eligible" | "unavailable" | "not_offered" | "slot_taken" | "error"; detail?: string };

export async function bookContinuation(
  db: RpcClient,
  userId: string,
  slotId: string,
  workshopId: string,
): Promise<BookContinuationResult> {
  const { data, error } = await db.rpc("book_continuation", {
    p_user: userId,
    p_slot: slotId,
    p_workshop: workshopId,
  });
  if (error || !data) return { code: "error", detail: error?.message };
  return data as BookContinuationResult;
}
