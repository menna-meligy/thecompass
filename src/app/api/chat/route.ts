import { NextResponse, type NextRequest } from "next/server";
import Anthropic from "@anthropic-ai/sdk";
import { createAdminClient } from "@/lib/supabase/server";
import { CHAT_MODEL, SYSTEM_PROMPT, TOOLS, searchScholarships } from "@/lib/chat/knowledge";
import { logError } from "@/lib/observability/logger";

export const runtime = "nodejs";
export const maxDuration = 30;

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

export async function POST(req: NextRequest) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (limited(ip)) return NextResponse.json({ error: "rate_limited" }, { status: 429 });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key || key.startsWith("your_")) return NextResponse.json({ error: "not_configured" }, { status: 503 });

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

  const client = new Anthropic({ apiKey: key });
  const db = (await createAdminClient()) as unknown as { from: (t: string) => any };

  try {
    const convo = [...messages];
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const res = await client.messages.create({
        model: CHAT_MODEL,
        max_tokens: 900,
        system: SYSTEM_PROMPT,
        tools: TOOLS,
        messages: convo,
      });

      if (res.stop_reason !== "tool_use" || round === MAX_TOOL_ROUNDS) {
        const reply = res.content
          .filter((b): b is Anthropic.TextBlock => b.type === "text")
          .map((b) => b.text)
          .join("\n")
          .trim();
        return NextResponse.json({ reply: reply || "…" });
      }

      convo.push({ role: "assistant", content: res.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const block of res.content) {
        if (block.type !== "tool_use") continue;
        let content: string;
        try {
          const rows = await searchScholarships(db, block.input as any);
          content = rows.length ? JSON.stringify(rows) : "No matching programmes in the database.";
        } catch (e) {
          logError(e, { where: "api/chat", op: "search" });
          content = "The database lookup failed. Tell the user to try again.";
        }
        results.push({ type: "tool_result", tool_use_id: block.id, content });
      }
      convo.push({ role: "user", content: results });
    }
    return NextResponse.json({ reply: "…" });
  } catch (e) {
    logError(e, { where: "api/chat", op: "model" });
    return NextResponse.json({ error: "failed" }, { status: 502 });
  }
}
