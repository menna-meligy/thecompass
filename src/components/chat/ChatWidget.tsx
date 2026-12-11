"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { Loader2, MessageCircle, Send, X } from "lucide-react";

interface Msg {
  role: "user" | "assistant";
  content: string;
}

const URL_RE = /(https?:\/\/[^\s)]+)/g;

/** Plain text with clickable links; no HTML is ever injected. */
function Linkified({ text }: { text: string }) {
  return (
    <>
      {text.split(URL_RE).map((part, i) =>
        /^https?:\/\//.test(part) ? (
          <a key={i} href={part} target="_blank" rel="noopener noreferrer" className="underline text-[#F59E0B] break-all">
            {part}
          </a>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

export default function ChatWidget() {
  const locale = useLocale();
  const isAr = locale === "ar";
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("thinking");
  const [input, setInput] = useState("");
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const endRef = useRef<HTMLDivElement>(null);

  const t = {
    title: isAr ? "اسأل البوصلة" : "Ask The Compass",
    hello: isAr
      ? "أهلاً! أنا البوصلة. اسألني عن المنح والقبول في الجامعات: الشروط، التمويل، والمواعيد."
      : "Hi! I'm The Compass. Ask me about scholarships and university admissions: requirements, funding and timing.",
    placeholder: isAr ? "اكتب سؤالك…" : "Type your question…",
    error: isAr ? "حصلت مشكلة. جرّب تاني بعد شوية." : "Something went wrong. Please try again.",
    unavailable: isAr ? "المساعد مش متاح دلوقتي." : "The assistant is unavailable right now.",
    wait: isAr ? "استنى شوية قبل الرسالة الجاية." : "Please wait a moment before the next message.",
    steps: (isAr
      ? { thinking: "بفهم سؤالك…", searching: "بدوّر في قاعدة المنح…", reading: "بقرا النتائج…", writing: "بكتب الإجابة…" }
      : { thinking: "Understanding your question…", searching: "Searching the scholarship database…", reading: "Reading the results…", writing: "Writing the answer…" }) as Record<string, string>,
    suggestions: isAr
      ? ["إيه المنح المتاحة لماجستير في ألمانيا؟", "شروط منحة شيفنينج؟", "أقدم إزاي لجامعة في بريطانيا؟"]
      : ["Which scholarships fit a master's in Germany?", "What are the Chevening requirements?", "How do I apply to a UK university?"],
  };

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [msgs, busy, open]);

  async function send(text: string) {
    const content = text.trim();
    if (!content || busy) return;
    const next: Msg[] = [...msgs, { role: "user", content }];
    setMsgs(next);
    setInput("");
    setBusy(true);
    try {
      setStatus("thinking");
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next, stream: true }),
      });
      let reply: string = res.status === 429 ? t.wait : res.status === 503 ? t.unavailable : t.error;
      if (res.ok && res.body) {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let got: string | null = null;
        const handle = (line: string) => {
          if (!line.trim()) return;
          try {
            const ev = JSON.parse(line);
            if (ev.status) setStatus(ev.status);
            else if (typeof ev.reply === "string") got = ev.reply;
          } catch {}
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          lines.forEach(handle);
        }
        handle(buf);
        if (got) reply = got;
      }
      setMsgs([...next, { role: "assistant", content: reply }]);
    } catch {
      setMsgs([...next, { role: "assistant", content: t.error }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {!open && (
        <button
          onClick={() => setOpen(true)}
          aria-label={t.title}
          className="fixed bottom-5 z-50 flex items-center gap-2 rounded-full bg-[#F59E0B] px-4 py-3 font-bold text-[#0a0f1a] shadow-xl hover:brightness-110"
          style={{ insetInlineEnd: 20 }}
        >
          <MessageCircle className="h-5 w-5" />
          <span className="text-sm">{t.title}</span>
        </button>
      )}

      {open && (
        <div
          dir={isAr ? "rtl" : "ltr"}
          className="fixed bottom-5 z-50 flex h-[min(560px,80vh)] w-[min(380px,calc(100vw-24px))] flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0d1526] shadow-2xl"
          style={{ insetInlineEnd: 12 }}
          role="dialog"
          aria-label={t.title}
        >
          <div className="flex items-center justify-between bg-[#F59E0B] px-4 py-3 text-[#0a0f1a]">
            <span className="font-black">{t.title}</span>
            <button onClick={() => setOpen(false)} aria-label="Close">
              <X className="h-5 w-5" />
            </button>
          </div>

          <div className="flex-1 space-y-3 overflow-y-auto p-4 text-sm">
            <div className="max-w-[85%] rounded-xl bg-white/10 px-3 py-2 text-white/90">{t.hello}</div>
            {msgs.length === 0 &&
              t.suggestions.map((s) => (
                <button
                  key={s}
                  onClick={() => send(s)}
                  className="block w-full rounded-lg border border-[#F59E0B]/40 px-3 py-2 text-start text-[#F59E0B] hover:bg-[#F59E0B]/10"
                >
                  {s}
                </button>
              ))}
            {msgs.map((m, i) => (
              <div
                key={i}
                className={
                  m.role === "user"
                    ? "ms-auto max-w-[85%] whitespace-pre-wrap rounded-xl bg-[#F59E0B] px-3 py-2 text-[#0a0f1a]"
                    : "max-w-[85%] whitespace-pre-wrap rounded-xl bg-white/10 px-3 py-2 text-white/90"
                }
              >
                <Linkified text={m.content} />
              </div>
            ))}
            {busy && (
              <div className="flex max-w-[85%] items-center gap-2 rounded-xl bg-white/10 px-3 py-2 text-white/70" role="status" aria-live="polite">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#F59E0B]" />
                <span>{t.steps[status] ?? t.steps.thinking}</span>
              </div>
            )}
            <div ref={endRef} />
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              send(input);
            }}
            className="flex gap-2 border-t border-white/10 p-3"
          >
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              maxLength={2000}
              placeholder={t.placeholder}
              className="min-w-0 flex-1 rounded-lg bg-white/10 px-3 py-2 text-sm text-white placeholder-white/40 outline-none"
            />
            <button
              type="submit"
              disabled={busy || !input.trim()}
              aria-label="Send"
              className="rounded-lg bg-[#F59E0B] px-3 text-[#0a0f1a] disabled:opacity-40"
            >
              <Send className="h-4 w-4" style={{ transform: isAr ? "scaleX(-1)" : undefined }} />
            </button>
          </form>
        </div>
      )}
    </>
  );
}
