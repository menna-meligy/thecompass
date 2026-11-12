"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useLocale } from "next-intl";
import { CheckCircle2, ChevronLeft, ChevronRight, Clock, Loader2, Users } from "lucide-react";
import BookingFlow from "@/components/booking/BookingFlow";
import { createClient } from "@/lib/supabase/client";
import {
  formatISODate,
  isoDate,
  isPastDate,
  monthName,
  normaliseDate,
  slotStartsAtISO,
  weekdays,
} from "@/lib/schedule-dates";

/**
 * The one calendar the whole product books through — the Self Awareness &
 * Career Direction session and all three workshops (1-on-1 and group). Point it
 * at an offering key and it shows exactly the times that offering is open for,
 * then hands off to the identical payment + receipt flow.
 *
 * A slot vanishes from here the instant someone's receipt is accepted, on every
 * open browser, because the list refreshes off a Postgres realtime subscription
 * with a polling fallback.
 */

interface Slot {
  id: string;
  date: string;
  start_time: string;
  end_time: string;
  capacity: number;
  booked_count: number;
  seats_left: number;
  /** Someone already holds this window; shown greyed out, not bookable. */
  taken?: boolean;
}

interface Props {
  /** "career" | "<workshopId>:individual" | "<workshopId>:group" */
  offering: string;
  title: string;
  price: number;
  isAr: boolean;
  /** Shown above the grid; defaults to a generic "pick a time". */
  heading?: string;
  /**
   * Set when the client is booking the next session of a workshop they already
   * paid for: picking a time books it outright, with no payment step.
   */
  continuation?: { workshopId: string; sessionNumber: number; sessionTotal: number; remainingAfter: number };
  /** A free session was just booked: refresh whatever counts their sessions, right away. */
  onBooked?: () => void;
  /** The client left the confirmation (to book the next one, or to finish). */
  onContinued?: () => void;
}

const REFRESH_MS = 10_000;

export default function OfferingCalendar({ offering, title, price, isAr, heading, continuation, onBooked, onContinued }: Props) {
  const locale = useLocale();
  const router = useRouter();
  const pathname = usePathname();

  const [cursor, setCursor] = useState(() => new Date());
  const [slots, setSlots] = useState<Slot[]>([]);
  const [blockedDates, setBlockedDates] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [selectedSlot, setSelectedSlot] = useState<Slot | null>(null);
  const [userId, setUserId] = useState<string | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [continued, setContinued] = useState<{
    number: number;
    total: number;
    remaining: number;
    emailed: boolean;
  } | null>(null);
  const [continueError, setContinueError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/availability/centralized-slots?offering=${encodeURIComponent(offering)}`,
        { cache: "no-store" },
      );
      if (!res.ok) return;
      const data = await res.json();
      setSlots(Array.isArray(data.slots) ? data.slots : []);
      setBlockedDates(new Set<string>(data.blockedDates ?? []));
    } catch {
      /* transient — the next poll retries */
    } finally {
      setLoading(false);
    }
  }, [offering]);

  useEffect(() => {
    setLoading(true);
    load();
  }, [load]);

  // Open on the first month that actually has a time, not an empty current month
  // when everything left is next month: nobody should have to hunt for availability.
  const jumped = useRef(false);
  useEffect(() => {
    if (jumped.current || slots.length === 0) return;
    jumped.current = true;
    const first = slots.filter((s) => !s.taken).map((s) => normaliseDate(s.date)).sort()[0] ?? normaliseDate(slots[0].date);
    const [y, m] = first.split("-").map(Number);
    const now = new Date();
    if (y !== now.getFullYear() || m - 1 !== now.getMonth()) setCursor(new Date(y, m - 1, 1));
  }, [slots]);

  // Live sync: react to any slot change, and poll as a fallback for when the
  // realtime socket isn't available.
  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel(`slots-${offering}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "availability_slots" }, () => load())
      .subscribe();

    const timer = setInterval(load, REFRESH_MS);
    return () => {
      clearInterval(timer);
      supabase.removeChannel(channel);
    };
  }, [load, offering]);

  useEffect(() => {
    const supabase = createClient();
    supabase.auth.getUser().then(({ data }) => {
      setUserId(data.user?.id ?? null);
      setAuthChecked(true);
    });
  }, []);

  const year = cursor.getFullYear();
  const month = cursor.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const leadingBlanks = new Date(year, month, 1).getDay();

  // Everything on the day, taken windows included, so a held time reads as
  // "Taken" instead of vanishing. Counts and the first-month jump use free ones.
  const freeSlots = slots.filter((s) => !s.taken);
  const byDate = new Map<string, Slot[]>();
  for (const s of slots) {
    const key = normaliseDate(s.date);
    if (!byDate.has(key)) byDate.set(key, []);
    byDate.get(key)!.push(s);
  }

  // When this month has nothing left, say where the next time is instead of
  // leaving a client to hunt through empty months with the arrow.
  const monthKey = `${year}-${String(month + 1).padStart(2, "0")}`;
  const monthHasTimes = freeSlots.some((s) => normaliseDate(s.date).startsWith(monthKey));
  const nextTimeDate = monthHasTimes
    ? null
    : freeSlots
        .map((s) => normaliseDate(s.date))
        .filter((d) => d > `${monthKey}-31`)
        .sort()[0] ?? null;

  function dayState(dateStr: string): "past" | "blocked" | "available" | "full" | "empty" {
    if (isPastDate(dateStr)) return "past";
    if (blockedDates.has(dateStr)) return "blocked";
    const day = byDate.get(dateStr) ?? [];
    if (day.some((s) => !s.taken)) return "available";
    return day.length > 0 ? "full" : "empty";
  }

  function chooseSlot(slot: Slot) {
    if (!userId) {
      router.push(`/${locale}/auth?redirect=${encodeURIComponent(pathname)}`);
      return;
    }
    setSelectedSlot(slot);
  }

  async function bookContinuation() {
    if (!selectedSlot || !continuation) return;
    setContinuing(true);
    setContinueError(null);
    try {
      const res = await fetch("/api/bookings/continue", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slotId: selectedSlot.id,
          workshopId: continuation.workshopId,
          locale: isAr ? "ar" : "en",
        }),
      });
      const data = await res.json();
      if (data.success) {
        setContinued({
          number: data.session_number,
          total: data.session_total,
          remaining: data.remaining,
          emailed: !!data.email_sent,
        });
        onBooked?.();
      } else {
        setContinueError(
          data.message || (isAr ? "مقدرناش نكمل الحجز. حاول تاني." : "Could not complete the booking. Please try again."),
        );
        load();
      }
    } catch {
      setContinueError(isAr ? "تعذر الاتصال بالخادم، تحقق من اتصالك" : "Could not connect, check your connection");
    } finally {
      setContinuing(false);
    }
  }

  // ── Continuation: confirm the time, nothing to pay ───────────────────────
  if (selectedSlot && userId && continuation) {
    const when = `${formatISODate(selectedSlot.date, isAr)} · ${selectedSlot.start_time} - ${selectedSlot.end_time}`;
    return (
      <div
        className="bg-[rgba(13,21,38,0.7)] border border-[rgba(245,158,11,0.12)] rounded-xl p-6 space-y-4"
        style={{ textAlign: isAr ? "right" : "left", direction: isAr ? "rtl" : "ltr" }}
        data-testid="continuation-card"
      >
        {continued ? (
          <>
            <div className="flex items-center gap-2 text-emerald-300">
              <CheckCircle2 className="w-5 h-5" />
              <h4 className="font-bold text-white" data-testid="continuation-confirmed">
                {isAr
                  ? `الجلسة ${continued.number} من ${continued.total} اتأكدت`
                  : `Session ${continued.number} of ${continued.total} is confirmed`}
              </h4>
            </div>
            <p className="text-white text-sm font-semibold">{when}</p>
            <p className="text-white/65 text-sm">
              {continued.emailed
                ? isAr
                  ? "بعتنالك تأكيد على الإيميل، وهنفكرك قبلها بساعة."
                  : "We've emailed you a confirmation and will remind you an hour before."
                : isAr
                  ? "الحجز اتحفظ، وهنفكرك قبل الجلسة بساعة."
                  : "It's saved, and we'll remind you an hour before."}
            </p>
            {continued.remaining > 0 ? (
              <p className="text-emerald-200 text-sm">
                {isAr
                  ? `فاضلك ${continued.remaining} ${continued.remaining === 1 ? "جلسة" : "جلسات"} من غير دفع.`
                  : `You have ${continued.remaining} more session${continued.remaining === 1 ? "" : "s"} to book, no payment needed.`}
              </p>
            ) : (
              <p className="text-emerald-200 text-sm">
                {isAr ? "حجزت كل جلسات الورشة ✓" : "You've booked every session of the workshop ✓"}
              </p>
            )}
            <div className="flex gap-2 flex-wrap">
              {continued.remaining > 0 && (
                <button
                  type="button"
                  onClick={async () => {
                    // Refresh first: the time just booked must not look free for a moment.
                    await load();
                    setSelectedDate(null);
                    setContinued(null);
                    setSelectedSlot(null);
                    onContinued?.();
                  }}
                  className="px-4 py-2 rounded-lg bg-amber-500 text-slate-900 font-bold"
                >
                  {isAr ? `احجز الجلسة ${continued.number + 1}` : `Book session ${continued.number + 1}`}
                </button>
              )}
              <Link
                href={`/${locale}/dashboard/bookings`}
                onClick={() => onContinued?.()}
                className="px-4 py-2 rounded-lg border border-white/20 text-white/80"
              >
                {isAr ? "شوف حجوزاتي" : "View my bookings"}
              </Link>
            </div>
          </>
        ) : (
          <>
            <h4 className="text-white font-bold">
              {isAr
                ? `الجلسة ${continuation.sessionNumber} من ${continuation.sessionTotal}`
                : `Session ${continuation.sessionNumber} of ${continuation.sessionTotal}`}
            </h4>
            <p className="text-white/80 text-sm">{when}</p>
            <p className="text-emerald-200/80 text-xs">
              {isAr
                ? "دي من الورشة اللي دفعت ثمنها، فمفيش دفع ولا إيصال. هتتأكد على طول."
                : "This is part of the workshop you've already paid for: no payment or receipt. It's confirmed straight away."}
            </p>
            {continueError && (
              <p role="alert" className="text-red-300 text-sm bg-red-500/10 rounded-lg px-3 py-2">
                {continueError}
              </p>
            )}
            <div className="flex gap-2">
              <button
                type="button"
                onClick={bookContinuation}
                disabled={continuing}
                className="px-4 py-2 rounded-lg bg-amber-500 text-slate-900 font-bold disabled:opacity-50"
              >
                {continuing ? (isAr ? "بنحجز..." : "Booking...") : isAr ? "أكّد الحجز" : "Confirm booking"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setSelectedSlot(null);
                  setContinueError(null);
                  load();
                }}
                disabled={continuing}
                className="px-4 py-2 rounded-lg border border-white/20 text-white/70"
              >
                {isAr ? "رجوع" : "Back"}
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  // ── Payment + receipt, identical for every offering ──────────────────────
  if (selectedSlot && userId) {
    return (
      <div
        className="bg-[rgba(13,21,38,0.7)] border border-[rgba(245,158,11,0.12)] rounded-xl p-6"
        style={{ textAlign: isAr ? "right" : "left", direction: isAr ? "rtl" : "ltr" }}
      >
        <BookingFlow
          sessionId={selectedSlot.id}
          offering={offering}
          workshopTitle={title}
          price={price}
          userId={userId}
          sessionStartsAt={slotStartsAtISO(selectedSlot.date, selectedSlot.start_time)}
          sessionEndsAt={slotStartsAtISO(selectedSlot.date, selectedSlot.end_time)}
          onBack={() => {
            setSelectedSlot(null);
            load();
          }}
        />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="bg-[rgba(13,21,38,0.7)] border border-[rgba(245,158,11,0.12)] rounded-xl p-6">
        <div className="flex items-center justify-center gap-2 text-white/40 text-sm py-6">
          <Loader2 className="w-4 h-4 animate-spin" />
          {isAr ? "جاري تحميل المواعيد..." : "Loading times..."}
        </div>
      </div>
    );
  }

  const daySlots = selectedDate ? (byDate.get(selectedDate) ?? []) : [];

  return (
    <div
      className="bg-[rgba(13,21,38,0.7)] border border-[rgba(245,158,11,0.12)] rounded-xl p-6"
      style={{ textAlign: isAr ? "right" : "left", direction: isAr ? "rtl" : "ltr" }}
    >
      <h3 className="text-white font-bold text-lg mb-6">
        {heading ?? (isAr ? "اختر موعداً" : "Choose a time")}
      </h3>

      {/* Month navigation */}
      <div className="flex items-center justify-between mb-6">
        <button
          type="button"
          onClick={() => setCursor(new Date(year, month - 1, 1))}
          className="p-2 hover:bg-white/10 rounded-lg transition-colors"
          aria-label={isAr ? "الشهر السابق" : "Previous month"}
        >
          <ChevronLeft className="w-5 h-5 text-white/60" style={{ transform: isAr ? "scaleX(-1)" : "none" }} />
        </button>
        <h2 className="text-white font-bold text-lg">
          {monthName(month, isAr)} {year}
        </h2>
        <button
          type="button"
          onClick={() => setCursor(new Date(year, month + 1, 1))}
          className="p-2 hover:bg-white/10 rounded-lg transition-colors"
          aria-label={isAr ? "الشهر التالي" : "Next month"}
        >
          <ChevronRight className="w-5 h-5 text-white/60" style={{ transform: isAr ? "scaleX(-1)" : "none" }} />
        </button>
      </div>

      {nextTimeDate && (
        <div
          role="status"
          data-testid="next-available"
          className="mb-5 flex items-center justify-between gap-3 flex-wrap rounded-lg bg-amber-500/10 border border-amber-400/30 px-3 py-2.5"
        >
          <span className="text-sm text-amber-100">
            {isAr ? "مفيش مواعيد فاضلة الشهر ده." : "No times left this month."}
          </span>
          <button
            type="button"
            onClick={() => {
              const [y, m] = nextTimeDate.split("-").map(Number);
              setCursor(new Date(y, m - 1, 1));
              setSelectedDate(nextTimeDate);
            }}
            className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-900 text-sm font-bold"
          >
            {isAr ? `أقرب موعد: ${formatISODate(nextTimeDate, true)} ←` : `Next available: ${formatISODate(nextTimeDate, false)} →`}
          </button>
        </div>
      )}

      {/* Legend */}
      <div className="mb-6 flex flex-wrap gap-4 text-sm">
        <span className="flex items-center gap-2">
          <span className="w-3 h-3 rounded-full bg-green-500" />
          <span className="text-white/70">{isAr ? "متاح" : "Available"}</span>
        </span>
        <span className="flex items-center gap-2">
          <span className="w-3 h-3 rounded-full bg-red-500" />
          <span className="text-white/70">{isAr ? "مقفول" : "Closed"}</span>
        </span>
        <span className="flex items-center gap-2">
          <span className="w-3 h-3 rounded-full bg-amber-400" />
          <span className="text-white/70">{isAr ? "محجوز" : "Taken"}</span>
        </span>
        <span className="flex items-center gap-2">
          <span className="w-3 h-3 rounded-full bg-white/20" />
          <span className="text-white/70">{isAr ? "مفيش مواعيد" : "No times"}</span>
        </span>
      </div>

      {/* Weekday header */}
      <div className="grid grid-cols-7 gap-2 mb-3">
        {weekdays(isAr).map((d) => (
          <div key={d} className="text-center text-white/50 text-xs font-semibold py-1">
            {d}
          </div>
        ))}
      </div>

      {/* Grid */}
      <div className="grid grid-cols-7 gap-2 mb-6">
        {Array.from({ length: leadingBlanks }).map((_, i) => (
          <div key={`blank-${i}`} className="aspect-square" />
        ))}
        {Array.from({ length: daysInMonth }, (_, i) => i + 1).map((day) => {
          const dateStr = isoDate(year, month, day);
          const state = dayState(dateStr);
          const isSelected = selectedDate === dateStr;
          const count = (byDate.get(dateStr) ?? []).filter((s) => !s.taken).length;

          return (
            <button
              key={day}
              type="button"
              data-date={dateStr}
              data-state={state}
              onClick={() => state === "available" && setSelectedDate(dateStr)}
              disabled={state !== "available"}
              title={
                state === "blocked"
                  ? isAr ? "اليوم ده مقفول" : "This day is closed"
                  : state === "full"
                    ? isAr ? "كل مواعيد اليوم ده اتحجزت" : "Every time this day is taken"
                    : count > 0
                    ? `${count} ${isAr ? "موعد" : "times"}`
                    : ""
              }
              className={`aspect-square rounded-lg p-2 transition-all flex flex-col items-center justify-center text-xs font-semibold ${
                isSelected
                  ? "ring-2 ring-amber-400 bg-green-500/30 border border-green-500/60 text-green-200"
                  : state === "available"
                    ? "bg-green-500/20 border border-green-500/40 text-green-300 hover:bg-green-500/30 cursor-pointer"
                    : state === "blocked"
                      ? "bg-red-500/15 border border-red-500/30 text-red-300/70 cursor-not-allowed"
                      : state === "full"
                        ? "bg-amber-500/10 border border-amber-500/30 text-amber-200/70 cursor-not-allowed"
                        : state === "past"
                        ? "bg-white/[0.03] border border-white/5 text-white/20 cursor-not-allowed"
                        : "bg-white/5 border border-white/10 text-white/35 cursor-not-allowed"
              }`}
            >
              <span>{day}</span>
              {state === "available" && count > 0 && (
                <span className="text-[0.6rem] font-normal opacity-70">{count}</span>
              )}
            </button>
          );
        })}
      </div>

      {/* Times for the chosen day */}
      {selectedDate && (
        <div className="border-t border-white/10 pt-4">
          <h4 className="text-white font-bold mb-3">
            {isAr ? "المواعيد المتاحة" : "Available times"}
          </h4>
          {daySlots.length === 0 ? (
            <p className="text-white/40 text-sm">
              {isAr ? "المواعيد اتحجزت. اختار يوم تاني." : "These times were just taken. Please pick another day."}
            </p>
          ) : (
            <div className="space-y-2">
              {daySlots.map((slot) => (
                <button
                  key={slot.id}
                  type="button"
                  data-testid="slot-time"
                  data-slot-id={slot.id}
                  data-taken={slot.taken ? "true" : undefined}
                  onClick={() => !slot.taken && chooseSlot(slot)}
                  disabled={!authChecked || !!slot.taken}
                  className={`w-full text-start p-3 rounded-lg border transition text-white disabled:cursor-not-allowed ${
                    slot.taken
                      ? "bg-white/[0.03] border-white/10 opacity-60"
                      : "bg-green-500/10 border-green-500/30 hover:bg-green-500/20 disabled:opacity-50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-2">
                      {authChecked ? (
                        <Clock className="w-4 h-4 text-green-400" />
                      ) : (
                        <Loader2 className="w-4 h-4 text-green-400 animate-spin" />
                      )}
                      <span className="font-semibold">
                        {slot.start_time} - {slot.end_time}
                      </span>
                    </span>
                    <span className="flex items-center gap-3">
                      {slot.taken && (
                        <span className="text-amber-300/80 text-sm font-bold">
                          {isAr ? "محجوز" : "Taken"}
                        </span>
                      )}
                      {!slot.taken && slot.capacity > 1 && (
                        <span className="flex items-center gap-1 text-white/50 text-xs">
                          <Users className="w-3.5 h-3.5" />
                          {slot.seats_left} {isAr ? "مكان" : "left"}
                        </span>
                      )}
                      {!slot.taken && (
                        <span className="text-green-400 text-sm font-bold">
                          {price.toLocaleString()} {isAr ? "ج.م" : "EGP"}
                        </span>
                      )}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {freeSlots.length === 0 && (
        <p className="text-white/35 text-sm text-center mt-6">
          {isAr
            ? "مفيش مواعيد متاحة حالياً، تابعنا قريباً."
            : "No times are open right now, check back soon."}
        </p>
      )}
    </div>
  );
}
