import { SYSTEM_PROMPT, TOOLS } from "./knowledge";

// Free-tier fallback: Gemini or Groq through their OpenAI-compatible endpoints.
// Same system prompt and same search_scholarships tool as the Anthropic path.
const MAX_TOOL_ROUNDS = 3;
const EMPTY = "Sorry, I could not answer that just now. Please try again. / معلش مقدرتش أجاوب دلوقتي، جرّب تاني.";

export async function runOpenAICompat(
  apiKey: string,
  gemini: boolean,
  messages: { role: string; content: string }[],
  search: (args: any) => Promise<string>,
  onStatus: (s: string) => void = () => {},
): Promise<string> {
  const url = gemini
    ? "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"
    : "https://api.groq.com/openai/v1/chat/completions";
  const model = process.env.CHAT_MODEL_FREE || (gemini ? "gemini-3.5-flash-lite" : "llama-3.3-70b-versatile");
  const tools = TOOLS.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
  const convo: any[] = [{ role: "system", content: SYSTEM_PROMPT }, ...messages];

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    // Free tiers return 429/503 under load: retry, then fall back to a second model.
    const models = [model, ...(gemini ? ["gemini-flash-lite-latest", "gemini-flash-latest"] : [])];
    let res: Response | null = null;
    let lastErr = "";
    for (let i = 0; i < models.length + 1; i++) {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: models[Math.min(i, models.length - 1)], messages: convo, tools, max_tokens: 900 }),
        signal: AbortSignal.timeout(12_000),
      }).catch((e) => { lastErr = String(e); return null; });
      if (res?.ok) break;
      if (res) lastErr = `${res.status}: ${(await res.text()).slice(0, 200)}`;
      if (res && ![429, 500, 503].includes(res.status)) break;
      await new Promise((r) => setTimeout(r, 600));
    }
    if (!res?.ok) throw new Error(`free model ${lastErr}`);
    const msg = (await res.json())?.choices?.[0]?.message;
    const calls = msg?.tool_calls;
    if (!calls?.length || round === MAX_TOOL_ROUNDS) onStatus("writing");
    if (!calls?.length || round === MAX_TOOL_ROUNDS) return String(msg?.content ?? "").trim() || EMPTY;
    convo.push(msg);
    for (const c of calls) {
      let args: any = {};
      try { args = JSON.parse(c.function?.arguments || "{}"); } catch {}
      convo.push({ role: "tool", tool_call_id: c.id, content: await search(args) });
    }
  }
  return EMPTY;
}
