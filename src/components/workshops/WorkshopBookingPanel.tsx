"use client";

import { useCallback, useEffect, useState } from "react";
import { Hourglass, PartyPopper, Repeat, User, Users } from "lucide-react";
import OfferingCalendar from "@/components/booking/OfferingCalendar";
import WorkshopProgress from "@/components/booking/WorkshopProgress";
import type { ContinuationStatus } from "@/lib/continuation";
import { OFFERING_PRICE, offeringKey, offeringSizeLabel, sessionsCount, type OfferingType } from "@/lib/offerings";

/**
 * Booking panel on a workshop page.
 *
 * A new client picks a single session or the whole bundle, then the same
 * calendar + payment flow the Self Awareness & Career Direction session uses.
 *
 * A client who already paid for the bundle sees something different: how many of
 * their sessions are booked, and a calendar where picking a time books it, with
 * nothing to pay. If their payment is still being reviewed we say so, plainly,
 * so they don't pay twice.
 */

interface Props {
  workshopId: string;
  workshopTitle: string;
  isAr: boolean;
  accentColor: string;
  /** Sessions in this workshop, so the bundle can say how many it buys. */
  sessionCount: number;
}

const TABS: { type: Exclude<OfferingType, "career">; icon: typeof User }[] = [
  { type: "individual", icon: User },
  { type: "group", icon: Users },
];

type Continuation = { workshopId: string; sessionNumber: number; sessionTotal: number; remainingAfter: number };

const EMPTY: ContinuationStatus = {
  eligible: false,
  parent_id: null,
  total: 0,
  used: 0,
  next_number: null,
  bundle_complete: false,
  awaiting_approval: false,
  sessions: [],
};

export default function WorkshopBookingPanel({ workshopId, workshopTitle, isAr, accentColor, sessionCount }: Props) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  const [type, setType] = useState<Exclude<OfferingType, "career">>("individual");
  const [status, setStatus] = useState<ContinuationStatus>(EMPTY);
  // 'free' = book a prepaid session; 'new' = buy something.
  const [mode, setMode] = useState<"new" | "free">("new");
  const [loaded, setLoaded] = useState(false);
  // While the confirmation of a free booking is on screen, keep the calendar in
  // free mode even if that was the last session: the counter updates at once,
  // but the confirmation must not be swapped for the paid checkout under them.
  const [locked, setLocked] = useState<Continuation | null>(null);

  const refresh = useCallback(async (opts: { switchToFree?: boolean } = {}) => {
    try {
      const res = await fetch(`/api/bookings/continue?workshopId=${encodeURIComponent(workshopId)}`, { cache: "no-store" });
      if (!res.ok) return;
      const d = (await res.json()) as ContinuationStatus;
      setStatus({ ...EMPTY, ...d });
      if (d.eligible && opts.switchToFree) {
        setMode("free");
        setType("group");
      }
      if (!d.eligible) setMode("new");
    } catch {
      /* the plain purchase flow still works */
    } finally {
      setLoaded(true);
    }
  }, [workshopId]);

  useEffect(() => {
    // A client with sessions to claim lands straight on claiming them.
    refresh({ switchToFree: true });
  }, [refresh]);

  const left = Math.max(0, status.total - status.used);
  const live: Continuation | null =
    mode === "free" && status.eligible && status.next_number
      ? { workshopId, sessionNumber: status.next_number, sessionTotal: status.total, remainingAfter: Math.max(0, left - 1) }
      : null;
  const continuation = locked ?? live;
  const free = !!continuation;
  const price = free ? 0 : OFFERING_PRICE[type];
  const suffix = offeringSizeLabel(type, isAr, sessionCount);
  const hasBundle = status.eligible || status.bundle_complete;

  return (
    <div style={{ direction: isAr ? "rtl" : "ltr" }}>
      {/* ── a bundle that is waiting on the coach ───────────────────────── */}
      {status.awaiting_approval && (
        <div role="status" data-testid="awaiting-approval" className="mb-4 rounded-xl border border-indigo-400/30 bg-indigo-500/10 p-4 flex gap-3">
          <Hourglass className="w-5 h-5 text-indigo-300 shrink-0 mt-0.5" />
          <div className="text-sm text-indigo-100 leading-relaxed">
            <strong>{t("دفعتك بتتراجع", "We're reviewing your payment")}</strong>
            <p className="mt-1 text-indigo-100/80">
              {t(
                `أول ما المرشد يأكدها هتقدر تحجز باقي جلسات الورشة من غير دفع تاني، وهنبعتلك إيميل. متدفعش مرتين.`,
                `As soon as your mentor confirms it, you can book the rest of the workshop without paying again, and we'll email you. Please don't pay twice.`,
              )}
            </p>
          </div>
        </div>
      )}

      {/* ── a client who already paid: their counter ────────────────────── */}
      {hasBundle && (
        <div data-testid="bundle-card" className="mb-4 rounded-xl border border-emerald-400/25 bg-emerald-500/5 p-4 space-y-3">
          {status.eligible ? (
            <p className="text-sm text-emerald-100 flex items-start gap-2">
              <Repeat className="w-4 h-4 mt-0.5 shrink-0 text-emerald-300" />
              <span>
                {t(
                  `انت دافع ثمن الورشة كاملة. فاضلك ${sessionsCount(left, true)}، اختار مواعيدهم من غير دفع ولا إيصال.`,
                  `You've paid for the whole workshop. You have ${left} session${left === 1 ? "" : "s"} left: pick their times, no payment or receipt needed.`,
                )}
              </span>
            </p>
          ) : (
            <p className="text-sm text-emerald-100 flex items-start gap-2">
              <PartyPopper className="w-4 h-4 mt-0.5 shrink-0 text-emerald-300" />
              <span>{t("حجزت كل جلسات الورشة. بالتوفيق!", "You've booked every session of this workshop. Enjoy!")}</span>
            </p>
          )}
          <WorkshopProgress total={status.total} sessions={status.sessions} isAr={isAr} highlight={status.next_number ? undefined : null} />
        </div>
      )}

      {/* ── switch between claiming a free session and buying something ─── */}
      {status.eligible && (
        <div className="grid grid-cols-2 gap-2 mb-3 p-1 rounded-xl" style={{ background: "rgba(15,23,42,0.6)", border: "1px solid rgba(148,163,184,0.12)" }}>
          <ModeButton active={free} accent={accentColor} onClick={() => { setMode("free"); setType("group"); }}>
            <Repeat className="h-3.5 w-3.5" />
            {t(`جلسة ${status.next_number} من ${status.total}، مجاناً`, `Session ${status.next_number} of ${status.total}, free`)}
          </ModeButton>
          <ModeButton active={!free} accent={accentColor} onClick={() => setMode("new")}>
            {t("حجز جديد (بدفع)", "New booking (paid)")}
          </ModeButton>
        </div>
      )}

      {/* single session / full bundle switch */}
      {!free && (
        <div
          className="grid grid-cols-2 gap-2 mb-4 p-1 rounded-xl"
          style={{ background: "rgba(15,23,42,0.6)", border: "1px solid rgba(148,163,184,0.12)" }}
        >
          {TABS.map((tab) => {
            const active = tab.type === type;
            const Icon = tab.icon;
            return (
              <button
                key={tab.type}
                type="button"
                onClick={() => setType(tab.type)}
                className="flex flex-col items-center gap-1 py-2.5 rounded-lg transition-all"
                style={{
                  background: active ? `${accentColor}1f` : "transparent",
                  border: `1px solid ${active ? `${accentColor}59` : "transparent"}`,
                  color: active ? accentColor : "rgba(255,255,255,0.5)",
                  fontWeight: active ? 800 : 600,
                  cursor: "pointer",
                }}
              >
                <span className="flex items-center gap-1.5 text-sm">
                  <Icon className="h-3.5 w-3.5" />
                  {offeringSizeLabel(tab.type, isAr, sessionCount)}
                </span>
                <span className="text-xs opacity-80">
                  {OFFERING_PRICE[tab.type].toLocaleString()} {isAr ? "ج.م" : "EGP"}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <OfferingCalendar
        key={`${type}-${free}`}
        continuation={continuation ?? undefined}
        onBooked={() => { setLocked(live); refresh(); }}
        onContinued={() => { setLocked(null); refresh(); }}
        offering={offeringKey(type, workshopId)}
        title={`${workshopTitle}, ${suffix}`}
        price={price}
        isAr={isAr}
        heading={free ? t("اختار ميعاد جلستك", "Choose your session time") : t("اختر موعداً", "Choose a time")}
      />
      {!loaded && <span className="sr-only">{t("بنحمّل...", "Loading...")}</span>}
    </div>
  );
}

function ModeButton({ active, accent, onClick, children }: { active: boolean; accent: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className="flex items-center justify-center gap-1.5 py-2.5 rounded-lg text-sm"
      style={{
        background: active ? `${accent}1f` : "transparent",
        color: active ? accent : "rgba(255,255,255,0.5)",
        fontWeight: active ? 800 : 600,
        cursor: "pointer",
      }}
    >
      {children}
    </button>
  );
}
