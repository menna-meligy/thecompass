import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/server";
import { capacityFor, parseOfferingKey, type OfferingType } from "@/lib/offerings";
import { isPastSlot, normaliseDate, shortTime, cairoNow } from "@/lib/schedule-dates";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Public availability feed. One endpoint for all four offerings, so the career
 * session and the three workshops can never drift apart.
 *
 * GET /api/availability/centralized-slots?offering=career
 * GET /api/availability/centralized-slots?offering=<workshopId>:individual
 * GET /api/availability/centralized-slots?offering=<workshopId>:group
 *
 * Returns every slot offered for that thing that is published, on an open day,
 * not pulled by the coach, and not in the past (Cairo wall-clock). Each carries
 * `taken`: true once someone holds it (a receipt uploaded counts), so every other
 * client sees it greyed out as taken instead of it silently disappearing, and
 * cannot book it. The booking API still re-checks atomically.
 */

interface SlotAssignmentRow {
  offering_type: OfferingType | null;
  workshop_id: string | null;
}

interface SlotRow {
  id: string;
  date: string;
  start_time: string;
  end_time: string;
  capacity: number;
  booked_count: number;
  status: string;
  admin_marked_status: string | null;
  is_day_block: boolean | null;
  committed_offering_type: OfferingType | null;
  committed_workshop_id: string | null;
  slot_assignments: SlotAssignmentRow[] | null;
}

export async function GET(request: NextRequest) {
  try {
    const offeringParam = request.nextUrl.searchParams.get("offering");
    const offering = parseOfferingKey(offeringParam);

    if (offeringParam && !offering) {
      return NextResponse.json({ error: "unknown_offering" }, { status: 400 });
    }

    const supabase = await createAdminClient();

    // Hand back any window whose holder walked away, before deciding what's free.
    await (supabase as any).rpc("expire_stale_holds");

    const today = cairoNow().date;

    const { data, error } = await (supabase as any)
      .from("availability_slots")
      .select(
        `id, date, start_time, end_time, capacity, booked_count, status,
         admin_marked_status, is_day_block, committed_offering_type, committed_workshop_id,
         slot_assignments(offering_type, workshop_id)`,
      )
      .eq("status", "published")
      .gte("date", today)
      .order("date", { ascending: true })
      .order("start_time", { ascending: true });

    if (error) {
      console.error("centralized-slots query failed:", error.message);
      return NextResponse.json({ slots: [], blockedDates: [] });
    }

    const rows = (data ?? []) as SlotRow[];

    // Days the admin closed entirely — greyed out on every calendar.
    const blockedDates = Array.from(
      new Set(rows.filter((r) => r.is_day_block).map((r) => normaliseDate(r.date))),
    );
    const blocked = new Set(blockedDates);

    const slots = rows
      .filter((row) => {
        if (row.is_day_block) return false;
        if (blocked.has(normaliseDate(row.date))) return false;
        // The coach pulled it: not offered to anyone, not even as "taken".
        if ((row.admin_marked_status ?? "available") === "unavailable") return false;
        if (isPastSlot(row.date, row.start_time)) return false;

        if (!offering) return true;

        // A window someone already holds stays on screen as "Taken" for every
        // client looking at an offering it was open for, so nobody thinks it
        // vanished or tries to book it. Windows never offered for this thing
        // are simply not shown.
        if (row.committed_offering_type) {
          const sameThing =
            row.committed_offering_type === offering.offeringType &&
            (row.committed_workshop_id ?? null) === offering.workshopId;
          if (sameThing) return true;
        }

        return (row.slot_assignments ?? []).some(
          (a) =>
            a.offering_type === offering.offeringType &&
            (a.workshop_id ?? null) === offering.workshopId,
        );
      })
      .map((row) => {
        // A window is ONE appointment: once someone has committed it to any
        // offering, or it is full, or the coach marked it full, it is taken for
        // every other client, whatever they were looking at.
        const committedElsewhere =
          !!row.committed_offering_type &&
          !!offering &&
          !(
            row.committed_offering_type === offering.offeringType &&
            (row.committed_workshop_id ?? null) === offering.workshopId
          );

        // Seats must be true for the offering the client is looking at. An
        // untaken window carries the admin's maximum (a group's 8), but booking
        // it as a 1-on-1 collapses it to one — so advertise the offering's own
        // capacity until something has actually committed the window.
        const effectiveCapacity = row.committed_offering_type
          ? row.capacity
          : offering
            ? capacityFor(offering.offeringType)
            : row.capacity;

        const taken =
          committedElsewhere ||
          row.admin_marked_status === "full" ||
          row.booked_count >= row.capacity;

        return {
          id: row.id,
          date: normaliseDate(row.date),
          start_time: shortTime(row.start_time),
          end_time: shortTime(row.end_time),
          capacity: effectiveCapacity,
          booked_count: row.booked_count,
          seats_left: taken ? 0 : Math.max(0, effectiveCapacity - row.booked_count),
          taken,
          offerings: (row.slot_assignments ?? [])
            .filter((a) => a.offering_type)
            .map((a) => ({ offering_type: a.offering_type, workshop_id: a.workshop_id })),
        };
      });

    return NextResponse.json({ slots, blockedDates });
  } catch (err) {
    console.error("centralized-slots error:", err);
    return NextResponse.json({ slots: [], blockedDates: [] });
  }
}
