"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarClock, CheckCircle2, Loader2, Lock, X } from "lucide-react";
import { CLIENT_CHANGE_LIMIT, CHANGE_NOTICE_HOURS, clientChangeWindow } from "@/lib/change-rules";
import { formatCairoWhen, formatISODate } from "@/lib/schedule-dates";

/**
 * Move or cancel one appointment.
 *
 * Used by the client on their bookings page and by the mentor on the admin
 * bookings page. The list only ever shows times that are open right now: for a
 * client, those the coach opened for what they booked; for the mentor, any open
 * time. The server re-checks everything (the 3-change limit, the 24-hour
 * notice, ownership, availability): this component only makes the rules visible
 * so nobody is surprised by one.
 */

interface Slot {
  id: string;
  date: string;
  start_time: string;
  end_time: string;
}

interface Props {
  bookingId: string;
  isAr: boolean;
  mode: "client" | "mentor";
  /** Client only: "career" | "<workshopId>:individual" | "<workshopId>:group". */
  offeringKey?: string;
  /** When the session starts now: explains the 24h rule and shows "moving from". */
  startsAt?: string | null;
  /** Client only: changes left, shown up front so there are no surprises. */
  remaining?: number;
  limit?: number;
  /** Mentor view: whose session this is, for the wording. */
  clientName?: string | null;
  /** False for the paid first session of a workshop: only the coach can cancel it. */
  canCancel?: boolean;
  /** After a successful change. Defaults to refreshing the page's data. */
  onDone?: (what: "moved" | "cancelled") => void;
}

export default function ChangeSession({
  bookingId,
  isAr,
  mode,
  offeringKey,
  startsAt,
  remaining,
  limit = CLIENT_CHANGE_LIMIT,
  clientName,
  canCancel = true,
  onDone,
}: Props) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  const router = useRouter();

  const [open, setOpen] = useState(false);
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [pick, setPick] = useState<Slot | null>(null);
  const [busy, setBusy] = useState<"move" | "cancel" | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [left, setLeft] = useState<number | undefined>(remaining);
  const [done, setDone] = useState<"moved" | "cancelled" | null>(null);

  const isClient = mode === "client";
  const window_ = useMemo(() => (isClient && startsAt ? clientChangeWindow(startsAt) : { ok: true as const }), [isClient, startsAt]);
  const noneLeft = isClient && left !== undefined && left <= 0;

  useEffect(() => {
    if (!open || slots) return;
    const qs = isClient && offeringKey ? `?offering=${encodeURIComponent(offeringKey)}` : "";
    let live = true;
    fetch(`/api/availability/centralized-slots${qs}`, { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => live && setSlots(Array.isArray(d.slots) ? d.slots.filter((x: { taken?: boolean }) => !x.taken) : []))
      .catch(() => live && setSlots([]));
    return () => {
      live = false;
    };
  }, [open, slots, isClient, offeringKey]);

  const byDate = useMemo(() => {
    const m = new Map<string, Slot[]>();
    for (const s of slots ?? []) m.set(s.date, [...(m.get(s.date) ?? []), s]);
    return m;
  }, [slots]);
  const days = [...byDate.keys()];
  const activeDay = day && byDate.has(day) ? day : days[0] ?? null;

  function finish(what: "moved" | "cancelled") {
    setDone(what);
    setOpen(false);
    setPick(null);
    setSlots(null);
    setConfirmCancel(false);
    if (onDone) onDone(what);
    else router.refresh();
  }

  async function send(body: Record<string, unknown>) {
    const res = await fetch(mode === "mentor" ? "/api/admin/bookings/reschedule" : "/api/bookings/change", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ booking_id: bookingId, locale: isAr ? "ar" : "en", ...body }),
    });
    return res.json().catch(() => ({}));
  }

  async function move() {
    if (!pick) return;
    setBusy("move");
    setMsg(null);
    try {
      const data = await send({ action: "reschedule", new_slot_id: pick.id });
      if (data.ok) {
        if (typeof data.remaining === "number") setLeft(data.remaining);
        const emailed = mode === "mentor" ? data.client_emailed : data.email_sent;
        setMsg({
          ok: true,
          text:
            mode === "mentor"
              ? emailed
                ? t(`اتنقلت، وبعتنا تأكيد لـ${clientName || "العميل"} على الإيميل.`, `Moved. ${clientName || "The client"} was emailed a confirmation.`)
                : t("اتنقلت، بس مقدرناش نبعت إيميل للعميل. كلّمه بنفسك.", "Moved, but the client could not be emailed. Let them know yourself.")
              : emailed
                ? t("ميعادك اتغيّر، وبعتنالك تأكيد على الإيميل.", "Your time was changed. We've emailed you a confirmation.")
                : t("ميعادك اتغيّر. (مقدرناش نبعتلك إيميل تأكيد، بس الحجز اتحفظ.)", "Your time was changed. (We couldn't email the confirmation, but it is saved.)"),
        });
        finish("moved");
      } else {
        setMsg({ ok: false, text: data.message || t("مقدرناش نغيّر الميعاد.", "Couldn't change the time.") });
        setSlots(null); // the list may be stale: reload it
        setPick(null);
      }
    } catch {
      setMsg({ ok: false, text: t("تعذر الاتصال بالخادم.", "Could not reach the server.") });
    } finally {
      setBusy(null);
    }
  }

  async function cancel() {
    setBusy("cancel");
    setMsg(null);
    try {
      const data = await send({ action: "cancel" });
      if (data.ok) {
        if (typeof data.remaining === "number") setLeft(data.remaining);
        setMsg({
          ok: true,
          text: data.email_sent
            ? t("الجلسة اتلغت، وبعتنالك تأكيد على الإيميل.", "Session cancelled. We've emailed you a confirmation.")
            : t("الجلسة اتلغت.", "Session cancelled."),
        });
        finish("cancelled");
      } else {
        setMsg({ ok: false, text: data.message || t("مقدرناش نلغي الجلسة.", "Couldn't cancel.") });
        setConfirmCancel(false);
      }
    } catch {
      setMsg({ ok: false, text: t("تعذر الاتصال بالخادم.", "Could not reach the server.") });
    } finally {
      setBusy(null);
    }
  }

  // ── a result message that survives the refresh ──────────────────────────
  const banner = msg && (
    <p
      role="status"
      className={`flex items-start gap-2 text-sm rounded-lg px-3 py-2 ${
        msg.ok ? "bg-emerald-500/10 text-emerald-300" : "bg-red-500/10 text-red-300"
      }`}
    >
      {msg.ok && <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />}
      <span>{msg.text}</span>
    </p>
  );

  // ── client: too close to the session ────────────────────────────────────
  if (isClient && !window_.ok) {
    return (
      <div dir={isAr ? "rtl" : "ltr"} className="space-y-2" data-testid="change-locked">
        {banner}
        {window_.reason === "too_late" && (
          <p className="flex items-start gap-2 text-xs text-white/55 bg-white/5 rounded-lg px-3 py-2">
            <Lock className="w-3.5 h-3.5 mt-0.5 shrink-0" />
            <span>
              {t(
                `التعديل والإلغاء بيقفلوا قبل الجلسة بـ ${CHANGE_NOTICE_HOURS} ساعة. لو محتاج تغيّر حاجة دلوقتي، كلّم المرشد.`,
                `Changes and cancellations close ${CHANGE_NOTICE_HOURS} hours before the session. If you need something changed now, please contact your mentor.`,
              )}
            </span>
          </p>
        )}
      </div>
    );
  }

  if (done) return <div dir={isAr ? "rtl" : "ltr"}>{banner}</div>;

  return (
    <div dir={isAr ? "rtl" : "ltr"} className="space-y-2" data-testid="change-session">
      {banner}

      {!open ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="flex items-center gap-1.5 px-4 py-2 bg-white/5 hover:bg-white/10 border border-white/10 text-white/80 text-sm font-bold rounded-lg transition"
          >
            <CalendarClock className="w-3.5 h-3.5" />
            {isClient ? t("غيّر الميعاد أو ألغِ", "Change time or cancel") : t("غيّر الميعاد", "Move session")}
          </button>
          {isClient && left !== undefined && (
            <ChangesLeft left={left} limit={limit} isAr={isAr} />
          )}
        </div>
      ) : (
        <div className="rounded-xl border border-white/10 bg-black/20 p-4 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <strong className="text-white text-sm">
              {isClient
                ? t("اختار ميعاد جديد", "Pick a new time")
                : t(`انقل جلسة ${clientName || "العميل"}`, `Move ${clientName ? `${clientName}'s` : "this"} session`)}
            </strong>
            <button type="button" onClick={() => { setOpen(false); setConfirmCancel(false); }} aria-label={t("إغلاق", "Close")}>
              <X className="w-4 h-4 text-white/50" />
            </button>
          </div>

          {isClient && left !== undefined && <ChangesLeft left={left} limit={limit} isAr={isAr} showRule />}
          {!isClient && (
            <p className="text-xs text-white/50">
              {t("هيوصل للعميل إيميل بالميعاد الجديد. مفيش حد أقصى على تعديلات المرشد.", "The client will be emailed the new time. A mentor's changes are never limited.")}
            </p>
          )}

          {noneLeft ? (
            <p className="text-sm text-amber-300 bg-amber-500/10 rounded-lg px-3 py-2">
              {t("استخدمت الـ 3 تعديلات. كلّم المرشد لو محتاج تغيير تاني.", "You've used all 3 changes. Please contact your mentor for another change.")}
            </p>
          ) : (
            <>
              {slots === null ? (
                <Loader2 className="w-4 h-4 animate-spin text-white/50" />
              ) : days.length === 0 ? (
                <p className="text-sm text-white/55">
                  {t("مفيش مواعيد متاحة دلوقتي. جرّب تاني بعدين أو كلّم المرشد.", "No times are open right now. Check back later or contact your mentor.")}
                </p>
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-2" role="tablist" aria-label={t("الأيام", "Days")}>
                    {days.map((d) => (
                      <button
                        key={d}
                        type="button"
                        role="tab"
                        aria-selected={d === activeDay}
                        onClick={() => { setDay(d); setPick(null); }}
                        className={`px-3 py-1.5 rounded-lg text-sm border transition ${
                          d === activeDay
                            ? "bg-amber-500/20 border-amber-400/60 text-amber-200 font-bold"
                            : "bg-white/5 border-white/10 text-white/70"
                        }`}
                      >
                        {formatISODate(d, isAr)}
                      </button>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-2" role="group" aria-label={t("الأوقات", "Times")}>
                    {(activeDay ? byDate.get(activeDay) ?? [] : []).map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        aria-pressed={pick?.id === s.id}
                        onClick={() => setPick(s)}
                        className={`px-3 py-1.5 rounded-lg text-sm border transition ${
                          pick?.id === s.id
                            ? "bg-amber-500 text-slate-900 border-amber-500 font-bold"
                            : "bg-white/5 text-white/80 border-white/10 hover:border-amber-400/40"
                        }`}
                      >
                        {s.start_time} - {s.end_time}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {pick && (
                <div className="text-sm rounded-lg bg-white/5 px-3 py-2 space-y-1" data-testid="change-summary">
                  {startsAt && (
                    <div className="text-white/50">
                      {t("من", "From")}: <span className="line-through">{formatCairoWhen(startsAt, isAr)}</span>
                    </div>
                  )}
                  <div className="text-white">
                    {t("إلى", "To")}: <strong>{formatISODate(pick.date, isAr)} · {pick.start_time} - {pick.end_time}</strong>
                  </div>
                  {isClient && left !== undefined && (
                    <div className="text-xs text-white/50">
                      {t(`هيتحسب كتعديل واحد، وهيفضلك ${Math.max(0, left - 1)} من ${limit}.`, `This uses 1 change; you'll have ${Math.max(0, left - 1)} of ${limit} left.`)}
                    </div>
                  )}
                </div>
              )}

              <div className="flex gap-2 flex-wrap items-center">
                <button
                  type="button"
                  onClick={move}
                  disabled={!pick || busy !== null}
                  className="px-4 py-2 rounded-lg bg-amber-500 text-slate-900 text-sm font-bold disabled:opacity-40"
                >
                  {busy === "move"
                    ? t("بنغيّر...", "Moving...")
                    : isClient
                      ? t("أكّد التغيير", "Confirm change")
                      : t("انقل وابعت للعميل", "Move and notify client")}
                </button>
                {isClient && canCancel && !confirmCancel && (
                  <button
                    type="button"
                    onClick={() => setConfirmCancel(true)}
                    disabled={busy !== null}
                    className="px-3 py-2 rounded-lg text-red-300 text-sm font-bold hover:bg-red-500/10"
                  >
                    {t("ألغِ الجلسة بدل ما أغيّرها", "Cancel the session instead")}
                  </button>
                )}
              </div>

              {isClient && !canCancel && (
                <p className="text-xs text-white/45">
                  {t(
                    "ده أول جلسة في ورشة دفعت ثمنها كاملة، فمينفعش تتلغي من هنا. لو محتاج تلغيها كلّم المرشد.",
                    "This is the first session of a workshop you paid for in full, so it can't be cancelled here. Contact your mentor if you need to cancel it.",
                  )}
                </p>
              )}

              {confirmCancel && (
                <div role="alertdialog" aria-label={t("تأكيد الإلغاء", "Confirm cancellation")} className="rounded-lg border border-red-400/30 bg-red-500/10 p-3 space-y-2" data-testid="cancel-confirm">
                  <p className="text-sm text-red-100">
                    {t(
                      "متأكد إنك عايز تلغي الجلسة؟ هتتحسب من الـ 3 تعديلات، ومينفعش ترجع فيها.",
                      "Cancel this session? It counts as one of your 3 changes and can't be undone.",
                    )}
                  </p>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={cancel}
                      disabled={busy !== null}
                      className="px-4 py-2 rounded-lg bg-red-500 text-white text-sm font-bold disabled:opacity-40"
                    >
                      {busy === "cancel" ? t("بنلغي...", "Cancelling...") : t("أيوه، ألغِ", "Yes, cancel it")}
                    </button>
                    <button type="button" onClick={() => setConfirmCancel(false)} className="px-4 py-2 rounded-lg border border-white/15 text-white/80 text-sm font-bold">
                      {t("لا، خليها", "Keep it")}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Three dots: how many of the 3 changes are left. */
function ChangesLeft({ left, limit, isAr, showRule }: { left: number; limit: number; isAr: boolean; showRule?: boolean }) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  return (
    <div className="flex items-center gap-2 text-xs text-white/60" data-testid="changes-left">
      <span className="flex gap-1" aria-hidden>
        {Array.from({ length: limit }, (_, i) => (
          <span key={i} className={`w-2.5 h-2.5 rounded-full ${i < left ? "bg-amber-400" : "bg-white/15"}`} />
        ))}
      </span>
      <span>
        {t(`فاضلك ${left} من ${limit} تعديلات أو إلغاءات`, `${left} of ${limit} changes or cancellations left`)}
        {showRule && (
          <span className="text-white/40">
            {t(` · متاحة لحد ${CHANGE_NOTICE_HOURS} ساعة قبل الجلسة`, ` · until ${CHANGE_NOTICE_HOURS} hours before the session`)}
          </span>
        )}
      </span>
    </div>
  );
}
