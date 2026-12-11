"use client";

import { useCallback, useEffect, useState } from "react";
import { useLocale } from "next-intl";
import AdminPageWrapper from "@/components/admin/AdminPageWrapper";

type Row = Record<string, any>;

const FIELDS: [string, string, boolean][] = [
  ["name_en", "Name (EN)", false], ["name_ar", "الاسم (AR)", false],
  ["provider", "Provider", false], ["country", "Country", false],
  ["official_url", "Official URL", false],
  ["funding_en", "Funding (EN)", true], ["funding_ar", "التمويل (AR)", true],
  ["eligibility_en", "Eligibility (EN)", true], ["eligibility_ar", "الأهلية (AR)", true],
  ["requirements_en", "Requirements (EN)", true], ["requirements_ar", "المتطلبات (AR)", true],
  ["deadline_note_en", "Typical deadline (EN)", true], ["deadline_note_ar", "الميعاد المعتاد (AR)", true],
];
const LEVELS = ["bachelor", "master", "phd", "postdoc"];
const blank = (): Row => ({ kind: "scholarship", level: [], egypt_eligible: true, published: true, verified_on: "" });

export default function ScholarshipsAdminPage() {
  const isAr = useLocale() === "ar";
  const [rows, setRows] = useState<Row[]>([]);
  const [edit, setEdit] = useState<Row | null>(null);
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    const r = await fetch("/api/admin/scholarships", { cache: "no-store" });
    if (r.ok) setRows(await r.json());
  }, []);
  useEffect(() => { load(); }, [load]);

  async function save() {
    const r = await fetch("/api/admin/scholarships", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(edit),
    });
    if (r.ok) { setEdit(null); setMsg(""); load(); }
    else setMsg((await r.json().catch(() => ({}))).error ?? "error");
  }
  async function del(id: string) {
    if (!confirm(isAr ? "حذف؟" : "Delete?")) return;
    await fetch(`/api/admin/scholarships?id=${id}`, { method: "DELETE" });
    load();
  }

  const input = "w-full rounded bg-white/10 px-2 py-1.5 text-sm text-white";

  return (
    <AdminPageWrapper>
      <div className="space-y-6 text-white">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-black">{isAr ? "المنح والقبول" : "Scholarships & admissions"}</h1>
            <p className="text-sm text-white/50">
              {isAr ? "الشات بوت بيجاوب من الجدول ده بس." : "The chatbot answers only from this list."}
            </p>
          </div>
          <button onClick={() => setEdit(blank())} className="rounded-lg bg-[#F59E0B] px-4 py-2 font-bold text-[#0a0f1a]">
            + {isAr ? "إضافة" : "Add"}
          </button>
        </div>

        {edit && (
          <div className="space-y-3 rounded-xl border border-white/10 bg-white/5 p-4">
            <div className="flex flex-wrap gap-4 text-sm">
              <select value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })} className="rounded bg-white/10 px-2 py-1">
                <option value="scholarship">scholarship</option><option value="admission">admission</option>
              </select>
              {LEVELS.map((l) => (
                <label key={l} className="flex items-center gap-1">
                  <input type="checkbox" checked={edit.level.includes(l)}
                    onChange={(e) => setEdit({ ...edit, level: e.target.checked ? [...edit.level, l] : edit.level.filter((x: string) => x !== l) })} />
                  {l}
                </label>
              ))}
              <label className="flex items-center gap-1"><input type="checkbox" checked={edit.egypt_eligible} onChange={(e) => setEdit({ ...edit, egypt_eligible: e.target.checked })} />Egypt eligible</label>
              <label className="flex items-center gap-1"><input type="checkbox" checked={edit.published} onChange={(e) => setEdit({ ...edit, published: e.target.checked })} />Published</label>
              <label className="flex items-center gap-1">Verified on
                <input type="date" value={edit.verified_on ?? ""} onChange={(e) => setEdit({ ...edit, verified_on: e.target.value })} className="rounded bg-white/10 px-2 py-1" />
              </label>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              {FIELDS.map(([k, label, long]) => (
                <label key={k} className="block text-xs text-white/60">{label}
                  {long
                    ? <textarea rows={2} value={edit[k] ?? ""} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} className={input} />
                    : <input value={edit[k] ?? ""} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} className={input} />}
                </label>
              ))}
            </div>
            {msg && <p className="text-sm text-red-400">{msg}</p>}
            <div className="flex gap-2">
              <button onClick={save} className="rounded-lg bg-[#F59E0B] px-4 py-2 font-bold text-[#0a0f1a]">{isAr ? "حفظ" : "Save"}</button>
              <button onClick={() => setEdit(null)} className="rounded-lg bg-white/10 px-4 py-2">{isAr ? "إلغاء" : "Cancel"}</button>
            </div>
          </div>
        )}

        <div className="divide-y divide-white/10 rounded-xl border border-white/10">
          {rows.map((r) => (
            <div key={r.id} className="flex items-center justify-between gap-3 p-3">
              <div className="min-w-0">
                <p className="font-bold">{isAr ? r.name_ar : r.name_en} {!r.published && <span className="text-xs text-white/40">(hidden)</span>}</p>
                <p className="truncate text-xs text-white/50">
                  {r.kind} · {r.country} · {r.level.join(", ")} · {r.verified_on ? `verified ${r.verified_on}` : "not verified"}
                </p>
              </div>
              <div className="flex gap-2 text-sm">
                <button onClick={() => setEdit({ ...r, verified_on: r.verified_on ?? "" })} className="rounded bg-white/10 px-3 py-1">{isAr ? "تعديل" : "Edit"}</button>
                <button onClick={() => del(r.id)} className="rounded bg-red-500/20 px-3 py-1 text-red-300">{isAr ? "حذف" : "Delete"}</button>
              </div>
            </div>
          ))}
          {rows.length === 0 && <p className="p-4 text-sm text-white/50">—</p>}
        </div>
      </div>
    </AdminPageWrapper>
  );
}
