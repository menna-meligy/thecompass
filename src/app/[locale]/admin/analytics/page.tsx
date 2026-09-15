import { getLocale } from "next-intl/server";
import { createAdminClient } from "@/lib/supabase/server";
import { formatCurrency } from "@/lib/utils";
import { offeringSizeLabel, isOfferingType, type OfferingType } from "@/lib/offerings";
import { Users, Wallet, TrendingDown, CalendarCheck } from "lucide-react";

export const dynamic = "force-dynamic";

/**
 * What the business is actually doing, read straight from its own tables.
 *
 * The centre of this page is the funnel. Every booking passes through the same
 * four gates, and the drop between any two is the thing worth acting on — a
 * pile of receipts that never get approved reads very differently from clients
 * who never upload one.
 */

type Card = { icon: React.ReactNode; label: string; value: string; sub?: string };

function Kpi({ icon, label, value, sub }: Card) {
  return (
    <div className="bg-[rgba(13,21,38,0.7)] border border-[rgba(245,158,11,0.12)] rounded-2xl p-5">
      <div className="w-9 h-9 rounded-lg bg-[rgba(245,158,11,0.1)] border border-[rgba(245,158,11,0.15)] flex items-center justify-center text-[#F59E0B] mb-3">
        {icon}
      </div>
      <p className="text-2xl font-black text-white leading-none mb-1">{value}</p>
      <p className="text-xs text-white/55 font-medium">{label}</p>
      {sub && <p className="text-xs text-white/30 mt-0.5">{sub}</p>}
    </div>
  );
}

function Bar({ label, value, of, hint, accent }: {
  label: string; value: number; of: number; hint?: string; accent: string;
}) {
  const pct = of > 0 ? Math.round((value / of) * 100) : 0;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3 mb-1.5">
        <span className="text-sm text-white/80 font-semibold">{label}</span>
        <span className="text-sm text-white/55 tabular-nums">
          {value}
          {of > 0 && <span className="text-white/30"> · {pct}%</span>}
        </span>
      </div>
      <div className="h-2 rounded-full overflow-hidden" style={{ background: "rgba(148,163,184,0.10)" }}>
        <div style={{ width: `${pct}%`, height: "100%", background: accent, transition: "width .3s" }} />
      </div>
      {hint && <p className="text-xs text-white/30 mt-1">{hint}</p>}
    </div>
  );
}

export default async function AdminAnalyticsPage() {
  const locale = await getLocale();
  const isAr = locale === "ar";
  const t = (ar: string, en: string) => (isAr ? ar : en);
  // Service role: these are project-wide counts, not one admin's own rows.
  const db = await createAdminClient();

  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);

  const [{ data: bookings }, { data: payments }, { data: profiles }, { data: slots }, { data: workshops }] =
    await Promise.all([
      db.from("bookings").select("id, status, offering_type, workshop_id, created_at, slot_reserved_at"),
      db.from("payments").select("id, booking_id, amount, status, proof_url, created_at"),
      db.from("profiles").select("id, role, created_at"),
      db.from("availability_slots").select("id, date, capacity, booked_count, status"),
      db.from("workshops").select("id, title_ar, title_en"),
    ]);

  const B = (bookings ?? []) as { id: string; status: string; offering_type: string | null; workshop_id: string | null; created_at: string }[];
  const P = (payments ?? []) as { booking_id: string; amount: number; status: string; proof_url: string | null; created_at: string }[];
  const U = (profiles ?? []) as { role: string; created_at: string }[];
  const S = (slots ?? []) as { date: string; capacity: number; booked_count: number; status: string }[];
  const W = (workshops ?? []) as { id: string; title_ar: string; title_en: string }[];

  const payFor = new Map(P.map((p) => [p.booking_id, p]));

  // ── the funnel ──
  const started = B.length;
  const withReceipt = B.filter((b) => !!payFor.get(b.id)?.proof_url).length;
  const confirmed = B.filter((b) => ["confirmed", "attended", "completed"].includes(b.status)).length;
  const attended = B.filter((b) => ["attended", "completed"].includes(b.status)).length;

  // ── money ──
  const paid = P.filter((p) => p.status === "paid");
  const revenue = paid.reduce((s, p) => s + Number(p.amount || 0), 0);
  const revenueMonth = paid
    .filter((p) => new Date(p.created_at) >= monthStart)
    .reduce((s, p) => s + Number(p.amount || 0), 0);
  const awaiting = P.filter((p) => p.status === "pending_verification").length;

  // ── people ──
  const clients = U.filter((u) => u.role !== "admin");
  const newClients = clients.filter((u) => new Date(u.created_at) >= monthStart).length;

  // ── seats offered vs taken, upcoming only ──
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = S.filter((s) => s.status === "published" && s.date >= today);
  const seats = upcoming.reduce((s, x) => s + (x.capacity || 0), 0);
  const taken = upcoming.reduce((s, x) => s + (x.booked_count || 0), 0);

  // ── what sells ──
  const byOffering = new Map<string, { label: string; count: number; revenue: number }>();
  for (const b of B) {
    const type = (isOfferingType(b.offering_type) ? b.offering_type : "career") as OfferingType;
    const w = W.find((x) => x.id === b.workshop_id);
    const name = w ? (isAr ? w.title_ar : w.title_en) : t("جلسة تحديد المسار", "Career session");
    const key = `${name} — ${offeringSizeLabel(type, isAr)}`;
    const cur = byOffering.get(key) ?? { label: key, count: 0, revenue: 0 };
    cur.count += 1;
    const p = payFor.get(b.id);
    if (p?.status === "paid") cur.revenue += Number(p.amount || 0);
    byOffering.set(key, cur);
  }
  const offerings = [...byOffering.values()].sort((a, b) => b.count - a.count);
  const topCount = offerings[0]?.count ?? 0;

  const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 100) : 0);

  return (
    <div className="max-w-6xl mx-auto space-y-6" dir={isAr ? "rtl" : "ltr"}>
      <div>
        <p className="text-xs font-bold uppercase tracking-widest text-[#F59E0B] mb-1">
          {t("النمو", "Growth")}
        </p>
        <h1 className="text-2xl font-black text-white">{t("التحليلات", "Analytics")}</h1>
        <p className="text-sm text-white/55 mt-2">
          {t(
            "كل رقم هنا محسوب من بياناتك مباشرة، بيتحدّث مع كل زيارة للصفحة.",
            "Every number is computed from your own data, refreshed on each visit.",
          )}
        </p>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <Kpi
          icon={<Wallet className="h-4 w-4" />}
          label={t("إجمالي المحصّل", "Revenue collected")}
          value={formatCurrency(revenue, locale)}
          sub={t(`${formatCurrency(revenueMonth, locale)} هذا الشهر`, `${formatCurrency(revenueMonth, locale)} this month`)}
        />
        <Kpi
          icon={<CalendarCheck className="h-4 w-4" />}
          label={t("حجوزات مؤكدة", "Confirmed bookings")}
          value={String(confirmed)}
          sub={t(`من ${started} محاولة`, `of ${started} started`)}
        />
        <Kpi
          icon={<Users className="h-4 w-4" />}
          label={t("العملاء", "Clients")}
          value={String(clients.length)}
          sub={t(`${newClients} جديد هذا الشهر`, `${newClients} new this month`)}
        />
        <Kpi
          icon={<TrendingDown className="h-4 w-4" />}
          label={t("إيصالات تنتظر مراجعتك", "Receipts awaiting you")}
          value={String(awaiting)}
          sub={awaiting > 0 ? t("محتاجة قرار", "needs a decision") : t("لا شيء معلّق", "nothing pending")}
        />
      </div>

      {/* Funnel */}
      <div className="bg-[rgba(13,21,38,0.7)] border border-[rgba(245,158,11,0.12)] rounded-2xl p-6">
        <h2 className="text-white font-black mb-1">{t("رحلة الحجز", "Booking funnel")}</h2>
        <p className="text-xs text-white/40 mb-5">
          {t("أكبر هبوط بين خطوتين هو اللي يستاهل شغلك.", "The biggest drop between two steps is the one worth working on.")}
        </p>
        <div className="space-y-4">
          <Bar label={t("بدأ حجز", "Started a booking")} value={started} of={started} accent="#F59E0B" />
          <Bar
            label={t("رفع إيصال", "Uploaded a receipt")}
            value={withReceipt}
            of={started}
            accent="#818CF8"
            hint={started > withReceipt
              ? t(`${started - withReceipt} بدأوا ومرفعوش إيصال`, `${started - withReceipt} started but never uploaded`)
              : undefined}
          />
          <Bar
            label={t("اتأكد", "Confirmed")}
            value={confirmed}
            of={started}
            accent="#22C55E"
            hint={withReceipt > confirmed
              ? t(`${withReceipt - confirmed} إيصال مستني قرارك`, `${withReceipt - confirmed} receipts still waiting on you`)
              : undefined}
          />
          <Bar
            label={t("حضر الجلسة", "Attended")}
            value={attended}
            of={started}
            accent="#C084FC"
            hint={confirmed > attended
              ? t(`${confirmed - attended} مؤكدة لسه مش متعلّمة حضور`, `${confirmed - attended} confirmed but not marked attended`)
              : undefined}
          />
        </div>
        <div className="mt-5 pt-4 border-t border-white/10 flex flex-wrap gap-6 text-sm">
          <span className="text-white/55">
            {t("تحويل من بداية لتأكيد", "Start → confirmed")}{" "}
            <span className="text-white font-black">{pct(confirmed, started)}%</span>
          </span>
          <span className="text-white/55">
            {t("من رفع الإيصال للتأكيد", "Receipt → confirmed")}{" "}
            <span className="text-white font-black">{pct(confirmed, withReceipt)}%</span>
          </span>
        </div>
      </div>

      <div className="grid md:grid-cols-2 gap-4">
        {/* What sells */}
        <div className="bg-[rgba(13,21,38,0.7)] border border-[rgba(245,158,11,0.12)] rounded-2xl p-6">
          <h2 className="text-white font-black mb-4">{t("الأكثر حجزاً", "What sells")}</h2>
          {offerings.length === 0 ? (
            <p className="text-sm text-white/35">{t("مفيش حجوزات لسه.", "No bookings yet.")}</p>
          ) : (
            <div className="space-y-4">
              {offerings.slice(0, 6).map((o) => (
                <Bar
                  key={o.label}
                  label={o.label}
                  value={o.count}
                  of={topCount}
                  accent="#F59E0B"
                  hint={o.revenue > 0 ? formatCurrency(o.revenue, locale) : undefined}
                />
              ))}
            </div>
          )}
        </div>

        {/* Seats */}
        <div className="bg-[rgba(13,21,38,0.7)] border border-[rgba(245,158,11,0.12)] rounded-2xl p-6">
          <h2 className="text-white font-black mb-1">{t("المواعيد القادمة", "Upcoming capacity")}</h2>
          <p className="text-xs text-white/40 mb-5">
            {t("مقاعد معروضة مقابل محجوزة في المواعيد اللي لسه جاية.", "Seats offered against seats taken on upcoming slots.")}
          </p>
          <Bar
            label={t("مقاعد محجوزة", "Seats taken")}
            value={taken}
            of={seats}
            accent="#22C55E"
            hint={t(`${seats - taken} مقعد لسه فاضي عبر ${upcoming.length} موعد`, `${seats - taken} seats free across ${upcoming.length} slots`)}
          />
          <div className="mt-5 pt-4 border-t border-white/10 text-sm text-white/55">
            {t("نسبة الإشغال", "Utilisation")}{" "}
            <span className="text-white font-black">{pct(taken, seats)}%</span>
          </div>
        </div>
      </div>

      <p className="text-xs text-white/25">
        {t(
          "زيارات الموقع وعدد الزوار في لوحة Vercel تحت Analytics.",
          "Page views and visitor counts live in the Vercel dashboard under Analytics.",
        )}
      </p>
    </div>
  );
}
