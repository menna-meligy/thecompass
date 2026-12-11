"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useLocale } from "next-intl";
import { formatCairoWhen } from "@/lib/schedule-dates";

interface S {
  id: string; status: string; mentor_response: string | null; mentor_response_note: string | null;
  client_name: string | null; title_ar: string | null; title_en: string | null; starts_at: string | null;
  feedback: { rating: number; mentor_response: string | null; loop_closed_at: string | null } | null;
  transcript: { status: string; published: boolean } | null;
}

/** mode "sessions": requests to accept + upcoming + past. mode "feedback": sessions with client feedback. */
export default function MentorSessionList({ mode }: { mode: "sessions" | "feedback" }) {
  const locale = useLocale();
  const isAr = locale === "ar";
  const L = (en: string, ar: string) => (isAr ? ar : en);
  const [rows, setRows] = useState<S[] | null>(null);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    const r = await fetch("/api/mentor/sessions", { cache: "no-store" });
    if (!r.ok) return setError(true);
    setRows(await r.json());
  }, []);
  useEffect(() => { load(); }, [load]);

  async function respond(id: string, response: "accepted" | "declined") {
    let note: string | null = null;
    if (response === "declined") {
      note = prompt(L("Reason (the coach will see it):", "السبب (المسؤول هيشوفه):"));
      if (note === null) return;
    }
    const r = await fetch("/api/mentor/sessions", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ booking_id: id, response, note }),
    });
    if (!r.ok) alert(L("Couldn't save. Try again.", "ماتسجلش. جرّب تاني."));
    load();
  }

  if (error) return <p className="text-red-400">{L("Couldn't load.", "ماقدرناش نحمّل.")}</p>;
  if (!rows) return <p className="text-white/50">…</p>;

  const now = Date.now();
  // A session that has started can't be accepted or declined any more.
  const isFuture = (s: S) => !s.starts_at || new Date(s.starts_at).getTime() > now;

  const Card = ({ s }: { s: S }) => (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-white/5 p-4">
      <div className="min-w-0">
        <p className="font-bold">{s.client_name ?? "—"}</p>
        <p className="text-sm text-white/60">{isAr ? s.title_ar : s.title_en}</p>
        <p className="text-xs text-white/40">{s.starts_at ? formatCairoWhen(s.starts_at, isAr) : L("No time set", "مفيش ميعاد")}</p>
        {s.mentor_response === "declined" && <p className="mt-1 text-xs text-red-300">{L("Declined", "مرفوضة")}{s.mentor_response_note ? `: ${s.mentor_response_note}` : ""}</p>}
        {s.feedback && (
          <p className="mt-1 text-xs text-[#F59E0B]">
            {"★".repeat(s.feedback.rating)}{" "}
            {s.feedback.loop_closed_at ? L("· replied", "· تم الرد") : L("· needs your reply", "· محتاج ردك")}
          </p>
        )}
      </div>
      <div className="flex flex-wrap gap-2 text-sm">
        {mode === "sessions" && s.status === "confirmed" && !s.mentor_response && isFuture(s) && (
          <>
            <button onClick={() => respond(s.id, "accepted")} className="rounded-lg bg-green-500 px-3 py-1.5 font-bold text-black">{L("Accept", "قبول")}</button>
            <button onClick={() => respond(s.id, "declined")} className="rounded-lg bg-red-500/20 px-3 py-1.5 text-red-300">{L("Decline", "رفض")}</button>
          </>
        )}
        {s.mentor_response === "accepted" && <span className="rounded-lg bg-green-500/15 px-3 py-1.5 text-green-300">{L("Accepted", "مقبولة")}</span>}
        <Link href={`/${locale}/session/${s.id}`} className="rounded-lg bg-[#F59E0B] px-3 py-1.5 font-bold text-[#0a0f1a]">
          {mode === "feedback" ? L("Open & reply", "افتح ورد") : L("Open room", "ادخل الغرفة")}
        </Link>
      </div>
    </div>
  );

  const Group = ({ title, list }: { title: string; list: S[] }) =>
    list.length === 0 ? null : (
      <section className="space-y-2">
        <h2 className="text-sm font-bold uppercase tracking-widest text-[#F59E0B]">{title}</h2>
        {list.map((s) => <Card key={s.id} s={s} />)}
      </section>
    );

  if (mode === "feedback") {
    const withFb = rows.filter((s) => s.feedback);
    return (
      <div className="space-y-6">
        <Group title={L("Needs your reply", "محتاج ردك")} list={withFb.filter((s) => !s.feedback!.loop_closed_at)} />
        <Group title={L("Replied", "تم الرد")} list={withFb.filter((s) => s.feedback!.loop_closed_at)} />
        {withFb.length === 0 && <p className="text-white/50">{L("No feedback yet.", "مفيش آراء لسه.")}</p>}
      </div>
    );
  }

  const upcoming = rows.filter(isFuture).reverse();
  return (
    <div className="space-y-6">
      <Group title={L("Waiting for your answer", "مستنية ردك")} list={upcoming.filter((s) => s.status === "confirmed" && !s.mentor_response)} />
      <Group title={L("Upcoming", "الجلسات الجاية")} list={upcoming.filter((s) => s.mentor_response)} />
      <Group title={L("Earlier", "بدأت أو خلصت")} list={rows.filter((s) => !isFuture(s))} />
      {rows.length === 0 && <p className="text-white/50">{L("No sessions yet.", "مفيش جلسات لسه.")}</p>}
    </div>
  );
}
