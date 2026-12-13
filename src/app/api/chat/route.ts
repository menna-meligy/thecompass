import { NextResponse, type NextRequest } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { createAdminClient } from "@/lib/supabase/server";
import { CHAT_MODEL, SYSTEM_PROMPT, TOOLS, searchScholarships } from "@/lib/chat/knowledge";
import { runOpenAICompat } from "@/lib/chat/openai-compat";
import { logError } from "@/lib/observability/logger";

export const runtime = "nodejs";
export const maxDuration = 60;

const MAX_MESSAGES = 12;
const MAX_CHARS = 2000;
const MAX_TOOL_ROUNDS = 3;

// Best-effort per-instance throttle: 12 messages a minute per IP. It stops a
// loop in someone's browser, not a determined attacker; put a real limiter
// (Vercel Firewall rate limit) in front if abuse shows up.
const hits = new Map<string, number[]>();
function limited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 12;
}

type Status = (s: string) => void;

/** The model sometimes invents a domain for the Book page; force the real one. */
function fixLinks(text: string, origin: string): string {
  return text
    .replace(/https?:\/\/[^\s/)]+(\/(?:ar|en)\/book)/gi, `${origin}$1`)
    .replace(/(^|[\s(])(\/(?:ar|en)\/book)\b/g, `$1${origin}$2`);
}
const DB_DOWN = {
  ar: "معلش، قاعدة بيانات المنح مش متاحة دلوقتي فمش هقدر أديك معلومات دقيقة. جرّب تاني بعد شوية، أو احجز جلسة مع المرشد من صفحة الحجز.",
  en: "Sorry, the scholarship database is unavailable right now, so I can't give you accurate details. Please try again shortly, or book a session with the mentor from the Book page.",
};
type Result = { reply: string } | { error: string; status: number };

export async function POST(req: NextRequest) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (limited(ip)) return NextResponse.json({ error: "rate_limited" }, { status: 429 });

  const real = (v?: string) => (v && !v.startsWith("your_") ? v : undefined);
  const key = real(process.env.ANTHROPIC_API_KEY);
  const freeKey = real(process.env.GEMINI_API_KEY) || real(process.env.GROQ_API_KEY);
  if (!key && !freeKey) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const body = await req.json().catch(() => null);
  const raw = Array.isArray(body?.messages) ? body.messages : [];
  const messages: Anthropic.MessageParam[] = raw
    .filter((m: any) => (m?.role === "user" || m?.role === "assistant") && typeof m?.content === "string" && m.content.trim())
    .slice(-MAX_MESSAGES)
    .map((m: any) => ({ role: m.role, content: String(m.content).slice(0, MAX_CHARS) }));
  if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  while (messages[0].role !== "user") messages.shift();

  const db = (await createAdminClient()) as unknown as { from: (t: string) => any };
  const wantStream = body?.stream === true;
  const origin = req.nextUrl.origin;
  const lastUser = String(messages[messages.length - 1].content);
  const lang: "ar" | "en" = /[\u0600-\u06FF]/.test(lastUser) ? "ar" : "en";
  let searchFailed = false;
  const msgsForModel = messages;

  const run = async (onStatus: Status): Promise<Result> => {
    const r = await run0(onStatus);
    if (!("reply" in r)) return r;
    // A failed lookup must never be reported as "not in the database".
    if (searchFailed) return { reply: DB_DOWN[lang] };
    return { reply: fixLinks(r.reply, origin) };
  };
  const run0 = async (onStatus: Status): Promise<Result> => {
    const lookup = async (args: any): Promise<string> => {
      onStatus("searching");
      try {
        const rows = await searchScholarships(db, args);
        onStatus("reading");
        return rows.length ? JSON.stringify(rows) : "No matching programmes in the database.";
      } catch (e) {
        logError(e, { where: "api/chat", op: "search" });
        searchFailed = true;
        return "The database lookup failed. Tell the user to try again.";
      }
    };
    onStatus("thinking");

    if (!key) {
      try {
        const reply = await runOpenAICompat(freeKey!, !!process.env.GEMINI_API_KEY, msgsForModel as { role: string; content: string }[], lookup, onStatus);
        return { reply };
      } catch (e) {
        logError(e, { where: "api/chat", op: "model-free" });
        return { error: "failed", status: 502 };
      }
    }

    const client = new Anthropic({ apiKey: key });
    try {
      const convo = [...msgsForModel];
      for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
        const res = await client.messages.create({
          model: CHAT_MODEL,
          max_tokens: 900,
          system: SYSTEM_PROMPT,
          tools: TOOLS,
          messages: convo,
        });

        if (res.stop_reason !== "tool_use" || round === MAX_TOOL_ROUNDS) {
          onStatus("writing");
          const reply = res.content
            .filter((b): b is Anthropic.TextBlock => b.type === "text")
            .map((b) => b.text)
            .join("\n")
            .trim();
          return { reply: reply || "…" };
        }

        convo.push({ role: "assistant", content: res.content });
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const block of res.content) {
          if (block.type !== "tool_use") continue;
          results.push({ type: "tool_result", tool_use_id: block.id, content: await lookup(block.input) });
        }
        convo.push({ role: "user", content: results });
      }
      return { reply: "…" };
    } catch (e) {
      logError(e, { where: "api/chat", op: "model" });
      return { error: "failed", status: 502 };
    }
  };

  if (!wantStream) {
    const r = await run(() => {});
    return "reply" in r ? NextResponse.json({ reply: r.reply }) : NextResponse.json({ error: r.error }, { status: r.status });
  }

  // Streaming: one JSON object per line, {status} while working, then {reply} or {error}.
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const out = (o: unknown) => controller.enqueue(enc.encode(JSON.stringify(o) + "\n"));
      try {
        const r = await run((status) => out({ status }));
        out(r);
      } catch {
        out({ error: "failed" });
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}
