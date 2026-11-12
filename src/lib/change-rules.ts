/**
 * The rules for a client changing a session, in a form the browser can import.
 *
 * The database is the authority (see supabase/booking_changes_migration.sql);
 * these are the same numbers, so the UI can explain a limit before the client
 * runs into it instead of failing after they tried.
 */

/** Edits and cancellations together, per client. The coach is never limited. */
export const CLIENT_CHANGE_LIMIT = 3;
/** A client may only change a session that is still this far away. */
export const CHANGE_NOTICE_HOURS = 24;

export type ChangeWindow = { ok: true } | { ok: false; reason: "started" | "too_late" };

/** Can a client still change a session that starts at `startsAt`? */
export function clientChangeWindow(startsAt: string | Date, now: Date = new Date()): ChangeWindow {
  const ms = new Date(startsAt).getTime() - now.getTime();
  if (ms <= 0) return { ok: false, reason: "started" };
  if (ms < CHANGE_NOTICE_HOURS * 3_600_000) return { ok: false, reason: "too_late" };
  return { ok: true };
}

/** "5h 20m", "1 day 3h": how long until changes close, for a gentle reminder. */
export function untilChangesClose(startsAt: string | Date, now: Date = new Date()): number {
  return new Date(startsAt).getTime() - now.getTime() - CHANGE_NOTICE_HOURS * 3_600_000;
}
