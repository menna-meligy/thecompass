import { NextResponse, type NextRequest } from "next/server";
import { requireAdmin } from "@/lib/admin-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TEXT = [
  "name_en", "name_ar", "provider", "country", "funding_en", "funding_ar",
  "eligibility_en", "eligibility_ar", "requirements_en", "requirements_ar",
  "deadline_note_en", "deadline_note_ar", "official_url",
] as const;
const LEVELS = ["bachelor", "master", "phd", "postdoc", "any"];

export async function GET() {
  const g = await requireAdmin();
  if (!g.ok) return g.response;
  const { data, error } = await g.admin.from("scholarships").select("*").order("kind").order("name_en");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json(data ?? []);
}

/** Create (no id) or update (id) one programme. */
export async function POST(req: NextRequest) {
  const g = await requireAdmin();
  if (!g.ok) return g.response;
  const b = await req.json().catch(() => ({}));

  const row: Record<string, unknown> = {
    kind: b.kind === "admission" ? "admission" : "scholarship",
    level: (Array.isArray(b.level) ? b.level : []).filter((l: string) => LEVELS.includes(l)),
    fields: (Array.isArray(b.fields) ? b.fields : []).map((f: unknown) => String(f).slice(0, 60)).slice(0, 20),
    egypt_eligible: b.egypt_eligible !== false,
    published: b.published !== false,
    verified_on: /^\d{4}-\d{2}-\d{2}$/.test(b.verified_on ?? "") ? b.verified_on : null,
    updated_at: new Date().toISOString(),
  };
  for (const k of TEXT) row[k] = typeof b[k] === "string" ? b[k].trim().slice(0, 4000) || null : null;

  if (!row.name_en || !row.name_ar || !row.provider || !row.country || !row.official_url) {
    return NextResponse.json({ error: "missing_fields" }, { status: 400 });
  }
  if (!/^https?:\/\//.test(String(row.official_url))) {
    return NextResponse.json({ error: "bad_url" }, { status: 400 });
  }

  const q = b.id
    ? g.admin.from("scholarships").update(row).eq("id", b.id)
    : g.admin.from("scholarships").insert(row);
  const { data, error } = await q.select().single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json(data);
}

export async function DELETE(req: NextRequest) {
  const g = await requireAdmin();
  if (!g.ok) return g.response;
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "bad_request" }, { status: 400 });
  const { error } = await g.admin.from("scholarships").delete().eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
