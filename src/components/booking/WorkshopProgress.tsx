import { Check } from "lucide-react";
import { formatISODate } from "@/lib/schedule-dates";
import { sessionsCount } from "@/lib/offerings";
import type { BundleSession } from "@/lib/continuation";

/**
 * "Session 2 of 4": where a client stands in a workshop they paid for.
 *
 * Purely presentational, so it renders the same on the server (the bookings
 * page) and in the browser (the workshop's booking panel). Sessions are numbered
 * in time order, so the dots read like a calendar, not like the order of booking.
 */
interface Props {
  total: number;
  sessions: Pick<BundleSession, "number" | "date" | "start_time">[];
  isAr: boolean;
  /** Smaller, for a card in a list. */
  compact?: boolean;
  /** Which dot to point at as "your next one"; defaults to the first open one. */
  highlight?: number | null;
}

export default function WorkshopProgress({ total, sessions, isAr, compact, highlight }: Props) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  const booked = new Map(sessions.map((s) => [s.number, s]));
  const used = booked.size;
  const left = Math.max(0, total - used);
  const nextOpen = highlight ?? (Array.from({ length: total }, (_, i) => i + 1).find((n) => !booked.has(n)) ?? null);

  return (
    <div
      dir={isAr ? "rtl" : "ltr"}
      data-testid="workshop-progress"
      aria-label={t(`${used} من ${total} جلسات محجوزة`, `${used} of ${total} sessions booked`)}
      className={compact ? "space-y-2" : "space-y-3"}
    >
      <div className="flex items-baseline justify-between gap-3 flex-wrap">
        <strong className={`text-white ${compact ? "text-sm" : "text-base"}`}>
          {t(`${used} من ${total} جلسات محجوزة`, `${used} of ${total} sessions booked`)}
        </strong>
        {left > 0 ? (
          <span className="text-xs text-emerald-300">
            {t(`${sessionsCount(left, true)} فاضلين، من غير دفع`, `${left} left to book, no payment needed`)}
          </span>
        ) : (
          <span className="text-xs text-emerald-300">{t("حجزت كل الجلسات ✓", "All sessions booked ✓")}</span>
        )}
      </div>

      <ol className="flex items-start gap-1.5" role="list">
        {Array.from({ length: total }, (_, i) => i + 1).map((n) => {
          const s = booked.get(n);
          const isNext = !s && n === nextOpen;
          return (
            <li key={n} className="flex-1 min-w-0 flex flex-col items-center gap-1" data-state={s ? "booked" : isNext ? "next" : "open"}>
              <span
                className={`flex items-center justify-center rounded-full font-bold ${compact ? "w-7 h-7 text-xs" : "w-9 h-9 text-sm"} ${
                  s
                    ? "bg-amber-500 text-slate-900"
                    : isNext
                      ? "border-2 border-dashed border-amber-400 text-amber-300"
                      : "border border-white/15 text-white/35"
                }`}
              >
                {s ? <Check className={compact ? "w-3.5 h-3.5" : "w-4 h-4"} /> : n}
              </span>
              <span className={`text-center leading-tight ${compact ? "text-[10px]" : "text-[11px]"} ${s ? "text-white/70" : isNext ? "text-amber-300" : "text-white/30"}`}>
                {s?.date ? formatISODate(s.date, isAr).replace(/ \d{4}$/, "") : isNext ? t("التالية", "Next") : ""}
              </span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
