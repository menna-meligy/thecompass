"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";

interface T { id: string; status: string; language: string | null; body: string | null; error: string | null; published: boolean; created_at: string }

const ERR: Record<string, [string, string]> = {
  no_key: ["Transcription isn't set up yet (missing OpenAI key).", "النسخ الصوتي مش متفعل لسه (مفتاح OpenAI ناقص)."],
  audio_too_large: ["Recording is over 24MB. Record in shorter parts.", "التسجيل أكبر من 24 ميجا. سجّل على أجزاء."],
  transcription_failed: ["Transcription failed. Try again.", "النسخ فشل. جرّب تاني."],
  audio_missing: ["Upload didn't arrive. Try again.", "الملف ماوصلش. جرّب تاني."],
  storage_unavailable: ["Storage is unavailable.", "التخزين مش متاح."],
};

/**
 * Staff: record the call (tab audio + mic) or upload a file, transcribe, then
 * choose whether the client sees it. Clients: read the published transcript.
 */
export default function TranscriptPanel({ bookingId, isAr, staff }: { bookingId: string; isAr: boolean; staff: boolean }) {
  const [items, setItems] = useState<T[]>([]);
  const [consent, setConsent] = useState(false);
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const rec = useRef<{ recorder: MediaRecorder; stop: () => void } | null>(null);
  const chunks = useRef<Blob[]>([]);
  const L = (en: string, ar: string) => (isAr ? ar : en);

  const load = useCallback(async () => {
    const r = await fetch(`/api/transcripts?booking_id=${bookingId}`, { cache: "no-store" });
    if (r.ok) setItems(await r.json());
  }, [bookingId]);
  useEffect(() => { load(); }, [load]);

  const fail = (code: string) => setErr((ERR[code] ?? [code, code])[isAr ? 1 : 0]);

  async function upload(blob: Blob, ext: string) {
    setErr("");
    setBusy(L("Uploading…", "بيترفع…"));
    try {
      const s = await fetch("/api/transcripts", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "start", booking_id: bookingId, ext }),
      });
      const start = await s.json();
      if (!s.ok) return fail(start.error);
      const { error } = await createClient().storage.from("session-audio").uploadToSignedUrl(start.path, start.token, blob);
      if (error) return fail("audio_missing");
      setBusy(L("Transcribing… this can take a few minutes", "بيتكتب… ممكن ياخد كام دقيقة"));
      const p = await fetch("/api/transcripts", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "process", id: start.id }),
      });
      if (!p.ok) fail((await p.json().catch(() => ({}))).error ?? "transcription_failed");
    } finally {
      setBusy("");
      load();
    }
  }

  async function startRecording() {
    setErr("");
    try {
      // The tab's audio carries the other person; the mic carries you. Mix both.
      const tab = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      if (tab.getAudioTracks().length === 0) {
        tab.getTracks().forEach((t) => t.stop());
        return setErr(L("No tab audio. Pick this tab and tick “Share tab audio”.", "مفيش صوت من التاب. اختار التاب وفعّل “Share tab audio”."));
      }
      const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
      const ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      ctx.createMediaStreamSource(new MediaStream(tab.getAudioTracks())).connect(dest);
      ctx.createMediaStreamSource(mic).connect(dest);
      const recorder = new MediaRecorder(dest.stream, { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 32000 });
      chunks.current = [];
      recorder.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
      recorder.onstop = () => {
        tab.getTracks().forEach((t) => t.stop());
        mic.getTracks().forEach((t) => t.stop());
        ctx.close();
        setRecording(false);
        upload(new Blob(chunks.current, { type: "audio/webm" }), "webm");
      };
      tab.getVideoTracks()[0]?.addEventListener("ended", () => recorder.state !== "inactive" && recorder.stop());
      recorder.start(5000);
      rec.current = { recorder, stop: () => recorder.stop() };
      setRecording(true);
    } catch {
      setErr(L("Recording was cancelled or isn't supported (use desktop Chrome/Edge).", "التسجيل اتلغى أو مش مدعوم (استخدم Chrome/Edge على الكمبيوتر)."));
    }
  }

  const btn = "rounded-lg px-4 py-2 text-sm font-bold disabled:opacity-40";

  return (
    <section className="space-y-4 rounded-xl border border-white/10 bg-white/5 p-4 text-white">
      <h2 className="font-black">{L("Transcript", "النص المكتوب للجلسة")}</h2>

      {staff && (
        <div className="space-y-3">
          <label className="flex items-start gap-2 text-sm text-white/70">
            <input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} className="mt-1" />
            {L("The client knows and agrees this session is recorded for a written transcript. The audio is deleted after transcription.",
               "العميل عارف وموافق إن الجلسة بتتسجل عشان تتكتب. التسجيل الصوتي بيتمسح بعد الكتابة.")}
          </label>
          <div className="flex flex-wrap gap-2">
            {!recording ? (
              <button disabled={!consent || !!busy} onClick={startRecording} className={`${btn} bg-red-500 text-white`}>
                ● {L("Start recording", "ابدأ التسجيل")}
              </button>
            ) : (
              <button onClick={() => rec.current?.stop()} className={`${btn} bg-white text-black`}>
                ■ {L("Stop & transcribe", "وقّف واكتب")}
              </button>
            )}
            <label className={`${btn} cursor-pointer bg-white/10 ${!consent || busy || recording ? "pointer-events-none opacity-40" : ""}`}>
              {L("Upload audio file", "ارفع ملف صوتي")}
              <input type="file" accept="audio/*,video/mp4" className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f, (f.name.split(".").pop() || "webm").toLowerCase()); e.target.value = ""; }} />
            </label>
          </div>
          <p className="text-xs text-white/40">
            {L("Recording works in desktop Chrome/Edge: choose this tab and tick “Share tab audio”.",
               "التسجيل بيشتغل على Chrome/Edge في الكمبيوتر: اختار التاب وفعّل “Share tab audio”.")}
          </p>
          {busy && <p className="text-sm text-[#F59E0B]">{busy}</p>}
          {err && <p className="text-sm text-red-400">{err}</p>}
        </div>
      )}

      {items.length === 0 && <p className="text-sm text-white/50">{L("No transcript yet.", "مفيش نص لسه.")}</p>}
      {items.map((t) => (
        <div key={t.id} className="space-y-2 rounded-lg bg-black/20 p-3">
          <div className="flex items-center justify-between text-xs text-white/50">
            <span>{new Date(t.created_at).toLocaleString(isAr ? "ar-EG" : "en-GB")} · {t.status}{t.language ? ` · ${t.language}` : ""}</span>
            {staff && t.status === "ready" && (
              <button
                onClick={async () => {
                  await fetch("/api/transcripts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "publish", id: t.id, published: !t.published }) });
                  load();
                }}
                className="rounded bg-white/10 px-2 py-1 text-white"
              >
                {t.published ? L("Shared with client · hide", "ظاهر للعميل · إخفاء") : L("Share with client", "شاركه مع العميل")}
              </button>
            )}
          </div>
          {t.status === "ready" && <p dir="auto" className="max-h-72 overflow-y-auto whitespace-pre-wrap text-sm text-white/90">{t.body}</p>}
          {t.status === "failed" && <p className="text-sm text-red-400">{(ERR[t.error ?? ""] ?? [t.error, t.error])[isAr ? 1 : 0]}</p>}
        </div>
      ))}
    </section>
  );
}
