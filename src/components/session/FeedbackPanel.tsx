"use client";

import { useEffect, useState } from "react";

interface Fb { rating: number; helpful: string | null; improve: string | null; next_goal: string | null; mentor_response: string | null; loop_closed_at: string | null }

/**
 * The feedback loop. Client: rate + say what helped/what to improve/what next.
 * Mentor: read it and reply, which closes the loop and emails the client.
 */
export default function FeedbackPanel({ bookingId, isAr, staff }: { bookingId: string; isAr: boolean; staff: boolean }) {
  const L = (en: string, ar: string) => (isAr ? ar : en);
  const [fb, setFb] = useState<Fb | null | undefined>(undefined);
  const [rating, setRating] = useState(0);
  const [helpful, setHelpful] = useState("");
  const [improve, setImprove] = useState("");
  const [next, setNext] = useState("");
  const [reply, setReply] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const load = () => fetch(`/api/feedback?booking_id=${bookingId}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then(setFb);
  useEffect(() => { load(); }, [bookingId]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit() {
    setBusy(true); setErr("");
    const r = await fetch("/api/feedback", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ booking_id: bookingId, rating, helpful, improve, next_goal: next }),
    });
    setBusy(false);
    if (r.ok) load();
    else setErr(r.status === 409 ? L("Already sent or session hasn't happened yet.", "اتبعت قبل كده أو الجلسة لسه ماحصلتش.") : L("Couldn't send. Try again.", "ماقدرناش نبعت. جرّب تاني."));
  }
  async function answer() {
    setBusy(true);
    const r = await fetch("/api/feedback", {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ booking_id: bookingId, mentor_response: reply }),
    });
    setBusy(false);
    if (r.ok) { setReply(""); load(); } else setErr(L("Couldn't send. Try again.", "ماقدرناش نبعت. جرّب تاني."));
  }

  const area = "w-full rounded-lg bg-white/10 px-3 py-2 text-sm text-white placeholder-white/30 outline-none";
  const stars = (n: number) => "★".repeat(n) + "☆".repeat(5 - n);

  if (fb === undefined) return null;

  return (
    <section className="space-y-3 rounded-xl border border-white/10 bg-white/5 p-4 text-white" aria-label="feedback">
      <h2 className="font-black">{L("Session feedback", "رأيك في الجلسة")}</h2>

      {fb ? (
        <div className="space-y-2 text-sm">
          <p className="text-xl text-[#F59E0B]" aria-label={`${fb.rating}/5`}>{stars(fb.rating)}</p>
          {fb.helpful && <p><b>{L("What helped: ", "إيه اللي فادك: ")}</b>{fb.helpful}</p>}
          {fb.improve && <p><b>{L("To improve: ", "نحسّن إيه: ")}</b>{fb.improve}</p>}
          {fb.next_goal && <p><b>{L("Next session: ", "الجلسة الجاية: ")}</b>{fb.next_goal}</p>}
          {fb.mentor_response ? (
            <div className="rounded-lg bg-[#F59E0B]/10 p-3">
              <p className="text-xs font-bold text-[#F59E0B]">{L("Mentor's reply", "رد المرشد")}</p>
              <p className="whitespace-pre-wrap">{fb.mentor_response}</p>
            </div>
          ) : staff ? (
            <div className="space-y-2">
              <textarea rows={3} value={reply} onChange={(e) => setReply(e.target.value)} maxLength={2000} className={area}
                placeholder={L("Reply and say what you'll change next time…", "رد وقول هتغيّر إيه المرة الجاية…")} />
              <button disabled={busy || !reply.trim()} onClick={answer} className="rounded-lg bg-[#F59E0B] px-4 py-2 text-sm font-bold text-[#0a0f1a] disabled:opacity-40">
                {L("Send reply & close loop", "ابعت الرد وقفّل الدايرة")}
              </button>
            </div>
          ) : (
            <p className="text-white/50">{L("Your mentor will reply here.", "المرشد هيرد عليك هنا.")}</p>
          )}
        </div>
      ) : staff ? (
        <p className="text-sm text-white/50">{L("The client hasn't sent feedback yet.", "العميل لسه ما بعتش رأيه.")}</p>
      ) : (
        <div className="space-y-3">
          <div className="flex gap-1 text-3xl" role="radiogroup" aria-label={L("Rating", "التقييم")}>
            {[1, 2, 3, 4, 5].map((n) => (
              <button key={n} role="radio" aria-checked={rating === n} aria-label={`${n}`} onClick={() => setRating(n)}
                className={n <= rating ? "text-[#F59E0B]" : "text-white/25"}>★</button>
            ))}
          </div>
          <textarea rows={2} value={helpful} onChange={(e) => setHelpful(e.target.value)} maxLength={2000} className={area} placeholder={L("What helped you most?", "إيه أكتر حاجة فادتك؟")} />
          <textarea rows={2} value={improve} onChange={(e) => setImprove(e.target.value)} maxLength={2000} className={area} placeholder={L("What could be better?", "إيه اللي ممكن يبقى أحسن؟")} />
          <textarea rows={2} value={next} onChange={(e) => setNext(e.target.value)} maxLength={2000} className={area} placeholder={L("What do you want from the next session?", "عايز إيه من الجلسة الجاية؟")} />
          {err && <p className="text-sm text-red-400">{err}</p>}
          <button disabled={busy || rating === 0} onClick={submit} className="rounded-lg bg-[#F59E0B] px-4 py-2 text-sm font-bold text-[#0a0f1a] disabled:opacity-40">
            {L("Send feedback", "ابعت رأيك")}
          </button>
        </div>
      )}
      {fb && err && <p className="text-sm text-red-400">{err}</p>}
    </section>
  );
}
