import { redirect } from "next/navigation";
import Link from "next/link";
import { getTranslations, getLocale } from "next-intl/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { formatCurrency } from "@/lib/utils";
import { offeringTitle, isOfferingType, offeringKey } from "@/lib/offerings";
import { CLIENT_CHANGE_LIMIT } from "@/lib/change-rules";
import { asRpc } from "@/lib/booking-changes";
import { continuationStatus, type ContinuationStatus } from "@/lib/continuation";
import { formatISODate, normaliseDate, shortTime, slotStartsAtISO } from "@/lib/schedule-dates";
import type { Booking } from "@/types/index";
import {
  Calendar, Clock, CheckCircle2, FileText, Compass, BookOpen, ArrowRight, MapPin, AlertTriangle, MessageSquare, Video
} from "lucide-react";
import PaymentCountdownTimer from "@/components/booking/PaymentCountdownTimer";
import MySessionsBoard, { type MySession } from "@/components/dashboard/MySessionsBoard";
import dynamic from "next/dynamic";

const ClientReflectionsCard = dynamic(
  () => import("@/components/dashboard/ClientReflectionsCard")
);
const ClientSessionNotesForm = dynamic(
  () => import("@/components/dashboard/ClientSessionNotesForm")
);
const MentorNotesDisplay = dynamic(
  () => import("@/components/dashboard/MentorNotesDisplay")
);
const SessionJoin = dynamic(() => import("@/components/dashboard/SessionJoin"));
const ChangeSession = dynamic(() => import("@/components/booking/ChangeSession"));
const WorkshopProgress = dynamic(() => import("@/components/booking/WorkshopProgress"));

const STATUS_STYLES: Record<string, { bg: string; color: string; border: string; label: string; labelAr: string }> = {
  pending:   { bg: "rgba(245,158,11,0.12)",  color: "#F59E0B", border: "rgba(245,158,11,0.35)",  label: "Pending",   labelAr: "قيد الانتظار" },
  confirmed: { bg: "rgba(34,197,94,0.12)",   color: "#22C55E", border: "rgba(34,197,94,0.35)",   label: "Confirmed", labelAr: "مؤكد" },
  cancelled: { bg: "rgba(239,68,68,0.12)",   color: "#EF4444", border: "rgba(239,68,68,0.35)",   label: "Cancelled", labelAr: "ملغي" },
  completed: { bg: "rgba(99,102,241,0.12)",  color: "#818CF8", border: "rgba(99,102,241,0.35)",  label: "Completed", labelAr: "مكتمل" },
  attended:  { bg: "rgba(168,85,247,0.12)",  color: "#C084FC", border: "rgba(168,85,247,0.35)",  label: "Attended",  labelAr: "تمّ الحضور" },
};

const PAYMENT_STYLES: Record<string, { bg: string; color: string; label: string; labelAr: string }> = {
  pending_verification: { bg: "rgba(99,102,241,0.12)", color: "#818CF8", label: "Pending review",  labelAr: "قيد المراجعة" },
  paid:                 { bg: "rgba(34,197,94,0.12)",  color: "#22C55E", label: "Paid",             labelAr: "مدفوع" },
  failed:               { bg: "rgba(239,68,68,0.12)",  color: "#EF4444", label: "Failed",           labelAr: "فشل" },
  refunded:             { bg: "rgba(148,163,184,0.10)", color: "#94A3B8", label: "Refunded",        labelAr: "مسترد" },
  pending:              { bg: "rgba(245,158,11,0.10)", color: "#F59E0B", label: "Pending",           labelAr: "معلّق" },
};

export default async function BookingsPage() {
  const t = await getTranslations("dashboard");
  const locale = await getLocale();
  const supabase = await createClient();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) redirect(`/${locale}/auth`);

  // How many edits/cancellations they have left. Service role: the log is not readable from the browser.
  const db = asRpc(await createAdminClient());
  const { data: changesUsed } = await db.rpc("client_changes_used", { p_user: user.id });
  const changesLeft = Math.max(0, CLIENT_CHANGE_LIMIT - Number(changesUsed ?? 0));

  const { data: bookings } = await supabase
    .from("bookings")
    .select(
      "*, workshop:workshops(id, title_ar, title_en), slot:availability_slots(id, date, start_time, end_time), payment:payments(*), payment_deadline, google_meet_link",
    )
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });

  // bookings→payments is one-to-many, so PostgREST returns `payment` as an array.
  // Collapse it to the most-recent single payment so the UI reads it as an object.
  const rows = ((bookings as unknown as Booking[]) ?? []).map((b) => {
    const pay = (b as unknown as { payment?: unknown }).payment;
    const single = Array.isArray(pay)
      ? [...(pay as { created_at?: string }[])].sort(
          (a, z) => new Date(z.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime(),
        )[0]
      : pay;
    return { ...b, payment: (single ?? undefined) as Booking["payment"] };
  });

  const isAr = locale === "ar";
  const workshopIdOf = (x: unknown) => (x as { workshop?: { id?: string } | null }).workshop?.id;

  // Where they stand in each workshop they bought in full ("2 of 4 booked").
  const bundleWorkshops = [
    ...new Set(
      rows
        .filter((r) => (r as unknown as { offering_type?: string }).offering_type === "group" && workshopIdOf(r))
        .map((r) => workshopIdOf(r) as string),
    ),
  ];
  const bundles = new Map<string, ContinuationStatus>();
  await Promise.all(
    bundleWorkshops.map(async (wid) => bundles.set(wid, await continuationStatus(db, user.id, wid))),
  );

  // The same bookings, shaped for the calendar / countdown / history board.
  const mySessions: MySession[] = rows.map((booking) => {
    const b = booking as unknown as {
      id: string;
      status: string;
      offering_type?: string | null;
      google_meet_link?: string | null;
      workshop?: { title_ar: string; title_en: string } | null;
      slot?: { date?: string; start_time?: string; end_time?: string } | null;
      payment?: { proof_url?: string | null; receipt_validation_status?: string | null } | null;
    };
    const offeringType = isOfferingType(b.offering_type) ? b.offering_type : "career";

    let state: MySession["state"];
    if (b.status === "cancelled") state = "cancelled";
    else if (b.status === "attended" || b.status === "completed") state = "attended";
    else if (b.status === "confirmed") state = "confirmed";
    else if (b.payment?.proof_url) state = "awaiting_review";
    else state = "awaiting_payment";

    return {
      id: b.id,
      title: offeringTitle(offeringType, b.workshop, isAr),
      date: b.slot?.date ? normaliseDate(b.slot.date) : null,
      start_time: b.slot?.start_time ?? null,
      end_time: b.slot?.end_time ?? null,
      state,
      meetLink: b.google_meet_link ?? null,
    };
  });

  return (
    <div className="min-h-screen bg-[#0f172a] px-4 py-10">
      <div style={{ maxWidth: "52rem", margin: "0 auto" }}>

        {/* Header */}
        <div className="mb-8">
          <h1 className="text-2xl font-black text-white mb-1">{t("bookings")}</h1>
          <p style={{ color: "rgba(255,255,255,0.4)", fontSize: "0.875rem" }}>
            {isAr ? "حجوزاتك الحالية والسابقة" : "Your current and past bookings"}
          </p>
        </div>

        <MySessionsBoard sessions={mySessions} locale={locale} />

        {/* ── Action Cards ── */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-10">
          {/* Book 1:1 Session */}
          <Link
            href={`/${locale}/book/general`}
            style={{
              display: "flex", alignItems: "center", gap: "14px",
              padding: "18px 20px", borderRadius: "12px",
              background: "#F59E0B", textDecoration: "none",
              boxShadow: "0 4px 24px rgba(245,158,11,0.35)",
              transition: "all 0.2s",
            }}
            className="hover:-translate-y-0.5 hover:shadow-[0_8px_32px_rgba(245,158,11,0.45)]"
          >
            <div style={{
              width: "44px", height: "44px", borderRadius: "8px",
              background: "rgba(0,0,0,0.15)", display: "flex",
              alignItems: "center", justifyContent: "center", flexShrink: 0,
            }}>
              <Compass className="h-6 w-6 text-[#0f172a]" />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 900, fontSize: "0.95rem", color: "#0f172a", lineHeight: 1.2 }}>
                {t("bookGeneral")}
              </div>
              <div style={{ fontSize: "0.75rem", color: "rgba(0,0,0,0.55)", marginTop: "2px" }}>
                {t("generalSessionDesc")}
              </div>
            </div>
            <ArrowRight className="h-4 w-4 text-[#0f172a]" style={{ flexShrink: 0, transform: isAr ? "rotate(180deg)" : undefined }} />
          </Link>

          {/* Discover Workshops */}
          <Link
            href={`/${locale}/workshops`}
            style={{
              display: "flex", alignItems: "center", gap: "14px",
              padding: "18px 20px", borderRadius: "12px",
              background: "rgba(30,41,59,0.8)",
              border: "1.5px solid rgba(245,158,11,0.25)",
              textDecoration: "none", transition: "all 0.2s",
            }}
            className="hover:border-[rgba(245,158,11,0.5)] hover:-translate-y-0.5"
          >
            <div style={{
              width: "44px", height: "44px", borderRadius: "8px",
              background: "rgba(245,158,11,0.1)", display: "flex",
              alignItems: "center", justifyContent: "center", flexShrink: 0,
            }}>
              <BookOpen className="h-6 w-6 text-[#F59E0B]" />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 800, fontSize: "0.95rem", color: "white", lineHeight: 1.2 }}>
                {t("discoverWorkshops")}
              </div>
              <div style={{ fontSize: "0.75rem", color: "rgba(255,255,255,0.4)", marginTop: "2px" }}>
                {t("workshopSessionDesc")}
              </div>
            </div>
            <ArrowRight className="h-4 w-4 text-white/40" style={{ flexShrink: 0, transform: isAr ? "rotate(180deg)" : undefined }} />
          </Link>
        </div>

        {/* ── Booking History ── */}
        <div className="flex items-center gap-2 mb-5">
          <Calendar className="h-4 w-4 text-[#F59E0B]" />
          <h2 style={{ fontSize: "0.75rem", fontWeight: 700, color: "rgba(255,255,255,0.6)", textTransform: "uppercase", letterSpacing: "0.1em" }}>
            {isAr ? "سجل الحجوزات" : "Booking History"}
          </h2>
        </div>

        {rows.length === 0 ? (
          <div style={{
            background: "rgba(30,41,59,0.4)", border: "1px solid rgba(245,158,11,0.10)",
            borderRadius: "12px", textAlign: "center", padding: "56px 24px",
          }}>
            <div style={{ marginBottom: "14px", display: "flex", justifyContent: "center" }}>
              <FileText size={40} style={{ color: "rgba(255,255,255,0.25)" }} />
            </div>
            <p style={{ color: "rgba(255,255,255,0.4)", fontSize: "0.95rem", marginBottom: "8px", fontWeight: 600 }}>
              {isAr ? "مفيش حجوزات لحد دلوقتي" : "No bookings yet"}
            </p>
            <p style={{ color: "rgba(255,255,255,0.25)", fontSize: "0.8rem", marginBottom: "20px" }}>
              {isAr ? "ابدأ رحلتك بحجز جلسة أو ورشة عمل" : "Start your journey by booking a session or workshop"}
            </p>
            <div className="flex items-center justify-center gap-3 flex-wrap">
              <Link
                href={`/${locale}/book/general`}
                style={{
                  display: "inline-flex", alignItems: "center", gap: "6px",
                  padding: "9px 18px", borderRadius: "8px",
                  background: "#F59E0B", color: "#0f172a",
                  fontWeight: 800, fontSize: "0.85rem", textDecoration: "none",
                }}
              >
                <Compass className="h-4 w-4" />
                {isAr ? "احجز جلسة" : "Book a Session"}
              </Link>
              <Link
                href={`/${locale}/workshops`}
                style={{
                  display: "inline-flex", alignItems: "center", gap: "6px",
                  padding: "9px 18px", borderRadius: "8px",
                  border: "1px solid rgba(245,158,11,0.3)", color: "#F59E0B",
                  fontWeight: 700, fontSize: "0.85rem", textDecoration: "none",
                  background: "transparent",
                }}
              >
                <BookOpen className="h-4 w-4" />
                {isAr ? "استكشف الورش" : "Explore Workshops"}
              </Link>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            {rows.map((booking) => {
              const b = booking as unknown as {
                offering_type?: string | null;
                workshop?: { id: string; title_ar: string; title_en: string } | null;
                slot?: { date?: string; start_time?: string; end_time?: string } | null;
              };
              const offeringType = isOfferingType(b.offering_type) ? b.offering_type : "career";
              const workshopTitle = offeringTitle(offeringType, b.workshop, isAr);
              const statusStyle = STATUS_STYLES[booking.status] || STATUS_STYLES.pending;
              const paymentStyle = booking.payment ? PAYMENT_STYLES[booking.payment.status] || PAYMENT_STYLES.pending : null;
              // 'attended' is what the coach's "حضر" button sets; 'completed' is
              // the older spelling. Either means the session happened, so the
              // reflection + notes section belongs here.
              const isPastBooking = booking.status === "attended" || booking.status === "completed";
              const bundle = offeringType === "group" && workshopIdOf(booking) ? bundles.get(workshopIdOf(booking) as string) : undefined;
              const inBundle = bundle?.sessions.find((x) => x.booking_id === booking.id);
              const isBundleParent = offeringType === "group" && !(booking as unknown as { is_continuation?: boolean }).is_continuation;
              const sessionStartsAt =
                b.slot?.date && b.slot?.start_time ? slotStartsAtISO(b.slot.date, b.slot.start_time) : null;
              // Notes are stored one per booking; show the client which session
              // each one is about rather than a bare "Mentor Notes" card.
              const sessionLabel = [
                workshopTitle,
                b.slot?.date ? formatISODate(b.slot.date, isAr) : null,
                b.slot?.start_time ? shortTime(b.slot.start_time) : null,
              ]
                .filter(Boolean)
                .join(" · ");

              return (
                <div key={booking.id} className="space-y-3">
                  {/* Main booking card */}
                  <div
                    style={{
                      background: "rgba(30,41,59,0.6)",
                      border: "1px solid rgba(245,158,11,0.12)",
                      borderRadius: "12px",
                      padding: "20px 22px",
                      transition: "border-color 0.15s",
                    }}
                  >
                    {/* Top row: title + status */}
                    <div className="flex items-start justify-between gap-3 flex-wrap mb-3">
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <p style={{ fontWeight: 800, color: "white", fontSize: "0.975rem", marginBottom: "4px", lineHeight: 1.3 }}>
                          {workshopTitle || (isAr ? "جلسة فردية" : "General Session")}
                          {inBundle && bundle && (
                            <span
                              data-testid="session-number"
                              style={{ marginInlineStart: "8px", fontSize: "0.7rem", fontWeight: 800, padding: "2px 8px", borderRadius: "999px", background: "rgba(245,158,11,0.15)", color: "#FCD34D" }}
                            >
                              {isAr ? `الجلسة ${inBundle.number} من ${bundle.total}` : `Session ${inBundle.number} of ${bundle.total}`}
                            </span>
                          )}
                        </p>

                        {/* Date + time */}
                        {b.slot?.date && (
                          <div className="flex items-center gap-3 flex-wrap" style={{ marginTop: "6px" }}>
                            <div className="flex items-center gap-1.5">
                              <Calendar className="h-3.5 w-3.5" style={{ color: "rgba(255,255,255,0.35)" }} />
                              <span style={{ fontSize: "0.8rem", color: "rgba(255,255,255,0.5)" }}>
                                {formatISODate(normaliseDate(b.slot.date), isAr)}
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5">
                              <Clock className="h-3.5 w-3.5" style={{ color: "rgba(255,255,255,0.35)" }} />
                              <span style={{ fontSize: "0.8rem", color: "rgba(255,255,255,0.5)" }}>
                                {shortTime(b.slot.start_time)}–{shortTime(b.slot.end_time)}
                              </span>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Status badge */}
                      <div
                        style={{
                          display: "inline-flex", alignItems: "center", gap: "5px",
                          padding: "5px 11px", borderRadius: "20px",
                          background: statusStyle.bg, border: `1px solid ${statusStyle.border}`,
                          flexShrink: 0,
                        }}
                      >
                        <CheckCircle2 className="h-3.5 w-3.5" style={{ color: statusStyle.color }} />
                        <span style={{ fontSize: "0.75rem", fontWeight: 700, color: statusStyle.color }}>
                          {isAr ? statusStyle.labelAr : statusStyle.label}
                        </span>
                      </div>
                    </div>

                    {/* Unfinished payment: the countdown is useless without a
                        way back into it, which is what stranded clients before. */}
                    {booking.status === "pending" && (() => {
                      const pay = booking.payment as unknown as {
                        status?: string;
                        proof_url?: string | null;
                        receipt_validation_status?: string | null;
                      } | undefined;
                      const underReview = !!pay?.proof_url && pay?.receipt_validation_status !== "needs_review";
                      const needsClearer = pay?.receipt_validation_status === "needs_review";
                      if (underReview) return null;

                      return (
                        <>
                          <div style={{ height: "1px", background: "rgba(255,255,255,0.06)", margin: "12px 0" }} />
                          {(booking as any).payment_deadline && (
                            <div style={{ marginBottom: "12px" }}>
                              <PaymentCountdownTimer paymentDeadline={(booking as any).payment_deadline} />
                            </div>
                          )}
                          <Link
                            href={`/${locale}/book/resume/${booking.id}`}
                            style={{
                              display: "flex", alignItems: "center", justifyContent: "center", gap: "8px",
                              padding: "12px 16px", borderRadius: "8px", marginBottom: "12px",
                              background: "#F59E0B", color: "#0f172a",
                              fontWeight: 900, fontSize: "0.9rem", textDecoration: "none",
                            }}
                          >
                            {needsClearer
                              ? (isAr ? "ارفع صورة أوضح للإيصال" : "Upload a clearer receipt")
                              : (isAr ? "أكمل الدفع" : "Complete payment")}
                            <ArrowRight className="h-4 w-4" style={{ transform: isAr ? "rotate(180deg)" : undefined }} />
                          </Link>
                        </>
                      );
                    })()}

                    {booking.status === "confirmed" && booking.payment?.status === "paid" && sessionStartsAt && (
                      <>
                        <div style={{ height: "1px", background: "rgba(255,255,255,0.06)", margin: "12px 0" }} />
                        <SessionJoin
                          startsAt={sessionStartsAt}
                          bookingId={booking.id}
                          bookingLink={(booking as unknown as { google_meet_link?: string | null }).google_meet_link}
                          locale={locale}
                        />
                      </>
                    )}

                    {/* Workshop bundle: where they stand, and a way to book the rest free */}
                    {bundle && bundle.total > 1 && (bundle.eligible || bundle.bundle_complete || inBundle) && (booking.status === "confirmed" || isPastBooking) && (
                      <div style={{ marginTop: "12px", padding: "12px 14px", borderRadius: "10px", background: "rgba(34,197,94,0.06)", border: "1px solid rgba(34,197,94,0.2)" }} data-testid="bundle-progress">
                        <WorkshopProgress total={bundle.total} sessions={bundle.sessions} isAr={isAr} compact />
                        {bundle.eligible && (
                          <Link
                            href={`/${locale}/workshops/${workshopIdOf(booking)}`}
                            style={{ display: "inline-block", marginTop: "10px", padding: "8px 14px", borderRadius: "8px", background: "#F59E0B", color: "#0f172a", fontWeight: 800, fontSize: "0.8rem" }}
                          >
                            {isAr ? `احجز باقي جلساتك (${bundle.total - bundle.used})` : `Book your remaining sessions (${bundle.total - bundle.used})`}
                          </Link>
                        )}
                      </div>
                    )}

                    {(booking.status === "confirmed" ||
                      (booking.status === "pending" && booking.payment?.status === "pending_verification")) &&
                      sessionStartsAt &&
                      new Date(sessionStartsAt).getTime() > Date.now() && (
                        <div style={{ marginTop: "12px" }}>
                          <ChangeSession
                            bookingId={booking.id}
                            isAr={isAr}
                            mode="client"
                            offeringKey={offeringKey(offeringType, (b.workshop as { id: string } | null)?.id)}
                            startsAt={sessionStartsAt}
                            remaining={changesLeft}
                            limit={CLIENT_CHANGE_LIMIT}
                            canCancel={!isBundleParent}
                          />
                        </div>
                      )}

                    {/* Divider */}
                    <div style={{ height: "1px", background: "rgba(255,255,255,0.06)", margin: "12px 0" }} />

                    {/* Bottom row: amount + payment status + receipt */}
                    <div className="flex items-center justify-between gap-3 flex-wrap">
                      <div className="flex items-center gap-3 flex-wrap">
                        {booking.payment && (
                          <span style={{ color: "#F59E0B", fontWeight: 900, fontSize: "0.95rem" }}>
                            {formatCurrency(booking.payment.amount, locale)}
                          </span>
                        )}
                        {booking.payment && paymentStyle && (
                          <div
                            style={{
                              display: "inline-flex", alignItems: "center", gap: "4px",
                              padding: "3px 9px", borderRadius: "12px",
                              background: paymentStyle.bg,
                            }}
                          >
                            <span style={{ fontSize: "0.7rem", fontWeight: 700, color: paymentStyle.color }}>
                              {isAr ? paymentStyle.labelAr : paymentStyle.label}
                            </span>
                          </div>
                        )}
                      </div>

                      {booking.payment?.proof_url && (
                        <div className="flex items-center gap-1.5">
                          <FileText className="h-3.5 w-3.5" style={{ color: "#22C55E" }} />
                          <span style={{ fontSize: "0.75rem", color: "#22C55E", fontWeight: 600 }}>
                            {isAr ? "تم رفع الإيصال ✓" : "Receipt uploaded ✓"}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Summary, assignments, notes and files for this session live in the roadmap. */}
                  {(booking.status === "confirmed" || isPastBooking) && (
                    <Link
                      href={`/${locale}/dashboard/roadmap?tab=sessions&session=${booking.id}`}
                      data-testid="open-record"
                      className="flex items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm font-bold"
                      style={{ background: "rgba(245,158,11,0.08)", border: "1px solid rgba(245,158,11,0.25)", color: "#FCD34D" }}
                    >
                      <span>{isAr ? "ملف الجلسة: الملخص والواجبات وملاحظاتك وملفاتك" : "Session file: summary, assignments, your notes and files"}</span>
                      <ArrowRight className="h-4 w-4 rtl:rotate-180" />
                    </Link>
                  )}

                  {/* Reflection and notes section for completed bookings */}
                  {isPastBooking && (
                    <div className="space-y-2">
                      {/* Reflection card */}
                      <ClientReflectionsCard
                        bookingId={booking.id}
                        clientId={user.id}
                        locale={locale as "ar" | "en"}
                      />

                      {/* Notes form */}
                      <ClientSessionNotesForm
                        bookingId={booking.id}
                        clientId={user.id}
                        locale={locale as "ar" | "en"}
                      />

                      {/* Mentor notes display */}
                      <MentorNotesDisplay
                        bookingId={booking.id}
                        clientId={user.id}
                        locale={locale as "ar" | "en"}
                        sessionLabel={sessionLabel}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
