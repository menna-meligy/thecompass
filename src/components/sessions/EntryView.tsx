"use client";

import { useState } from "react";
import { FileText, Image as ImageIcon, Loader2, Pencil, Trash2, X } from "lucide-react";
import type { SessionEntry } from "@/lib/session-records";

/**
 * One entry of a session record: who said it, when, the words, the files.
 * The author can edit or delete their own; the mentor can publish a draft.
 */

interface Props {
  entry: SessionEntry;
  isAr: boolean;
  viewer: "mentee" | "mentor";
  clientName?: string | null;
  /** Replies are shown smaller and indented by their parent. */
  isReply?: boolean;
  onChanged: () => void;
}

function bytes(n: number | null) {
  if (!n) return "";
  return n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
}

function when(iso: string, isAr: boolean) {
  return new Intl.DateTimeFormat(isAr ? "ar-EG" : "en-GB", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: "Africa/Cairo",
  }).format(new Date(iso));
}

export function authorLabel(e: SessionEntry, viewer: "mentee" | "mentor", isAr: boolean, clientName?: string | null) {
  if (e.mine) return isAr ? "انت" : "You";
  if (e.author_role === "mentor") return isAr ? "المرشد" : "Your mentor";
  return clientName || e.author_name || (isAr ? "العميل" : "The client");
}

export default function EntryView({ entry, isAr, viewer, clientName, isReply, onChanged }: Props) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(entry.body);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function call(kind: string, run: () => Promise<Response>) {
    setBusy(kind);
    setError(null);
    try {
      const res = await run();
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setError(data.message || t("حصلت مشكلة. جرّب تاني.", "Something went wrong. Please try again."));
        return false;
      }
      return true;
    } catch {
      setError(t("تعذر الاتصال بالخادم.", "Could not reach the server."));
      return false;
    } finally {
      setBusy(null);
    }
  }

  const save = async () => {
    if (await call("save", () => fetch("/api/session-records", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry_id: entry.id, body: text, locale: isAr ? "ar" : "en" }),
    }))) {
      setEditing(false);
      onChanged();
    }
  };
  const publish = async () => {
    if (await call("publish", () => fetch("/api/session-records", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entry_id: entry.id, publish: true, locale: isAr ? "ar" : "en" }),
    }))) onChanged();
  };
  const remove = async () => {
    if (await call("delete", () => fetch(`/api/session-records?entry_id=${entry.id}&locale=${isAr ? "ar" : "en"}`, { method: "DELETE" }))) onChanged();
    else setConfirmDelete(false);
  };
  const removeFile = async (id: string) => {
    if (await call("file", () => fetch(`/api/session-records?file_id=${id}&locale=${isAr ? "ar" : "en"}`, { method: "DELETE" }))) onChanged();
  };

  const mentorSide = entry.author_role === "mentor";

  return (
    <div
      data-testid={`entry-${entry.kind}`}
      data-entry-id={entry.id}
      className={`rounded-lg border px-3 py-2.5 ${
        mentorSide ? "border-amber-400/20 bg-amber-500/5" : "border-sky-400/20 bg-sky-500/5"
      } ${isReply ? "text-[13px]" : "text-sm"}`}
    >
      <div className="flex items-center gap-2 flex-wrap text-xs mb-1.5">
        <strong className={mentorSide ? "text-amber-200" : "text-sky-200"}>{authorLabel(entry, viewer, isAr, clientName)}</strong>
        <span className="text-white/35">{when(entry.created_at, isAr)}</span>
        {entry.edited_at && <span className="text-white/35">· {t("اتعدّل", "edited")}</span>}
        {!entry.published && (
          <span className="px-1.5 py-0.5 rounded bg-white/10 text-white/70 font-bold" data-testid="draft-badge">
            {t("مسودة، انت بس اللي شايفها", "Draft, only you can see this")}
          </span>
        )}
      </div>

      {editing ? (
        <div className="space-y-2">
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} dir="auto" aria-label={t("عدّل", "Edit")} className="w-full rounded-lg bg-white/5 border border-white/10 px-3 py-2 text-sm text-white" />
          <div className="flex gap-2">
            <button type="button" onClick={save} disabled={busy !== null} className="px-3 py-1.5 rounded-lg bg-amber-500 text-slate-900 text-xs font-bold disabled:opacity-40">
              {busy === "save" ? <Loader2 className="w-3 h-3 animate-spin" /> : t("احفظ", "Save")}
            </button>
            <button type="button" onClick={() => { setEditing(false); setText(entry.body); setError(null); }} className="px-3 py-1.5 rounded-lg text-xs text-white/60">
              {t("إلغاء", "Cancel")}
            </button>
          </div>
        </div>
      ) : (
        entry.body && <p className="whitespace-pre-wrap text-white/90 leading-relaxed" dir="auto">{entry.body}</p>
      )}

      {entry.files.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-2" aria-label={t("الملفات", "Files")}>
          {entry.files.map((f) => {
            const isImage = (f.content_type ?? "").startsWith("image/");
            return (
              <li key={f.id} className="flex items-center gap-1 text-xs bg-white/5 border border-white/10 rounded-lg ps-2 pe-1 py-1">
                {f.url ? (
                  <a href={f.url} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1.5 text-amber-200 hover:underline" data-testid="file-link">
                    {isImage ? <ImageIcon className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
                    <span className="max-w-[180px] truncate">{f.name}</span>
                    <span className="text-white/35">{bytes(f.size_bytes)}</span>
                  </a>
                ) : (
                  <span className="flex items-center gap-1.5 text-white/50" title={t("الرابط مش متاح دلوقتي، اعمل ريفريش", "The link isn't available right now: refresh")}>
                    <FileText className="w-3.5 h-3.5" /> {f.name}
                  </span>
                )}
                {entry.mine && !editing && (entry.body.trim() !== "" || entry.files.length > 1) && (
                  <button type="button" onClick={() => removeFile(f.id)} disabled={busy !== null} aria-label={t("شيل الملف", "Remove file")} className="p-0.5 text-white/35 hover:text-red-300">
                    <X className="w-3 h-3" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {(entry.mine || (viewer === "mentor" && !entry.published)) && !editing && (
        <div className="mt-2 flex items-center gap-3 text-xs">
          {viewer === "mentor" && entry.mine && !entry.published && (
            <button type="button" onClick={publish} disabled={busy !== null} className="px-3 py-1 rounded-lg bg-emerald-500/90 text-white font-bold disabled:opacity-40" data-testid="publish">
              {busy === "publish" ? t("بننشر...", "Publishing...") : t("انشر للعميل", "Publish to the client")}
            </button>
          )}
          {entry.mine && (
            <>
              <button type="button" onClick={() => setEditing(true)} className="flex items-center gap-1 text-white/50 hover:text-white">
                <Pencil className="w-3 h-3" /> {t("عدّل", "Edit")}
              </button>
              {!confirmDelete ? (
                <button type="button" onClick={() => setConfirmDelete(true)} className="flex items-center gap-1 text-white/50 hover:text-red-300">
                  <Trash2 className="w-3 h-3" /> {t("امسح", "Delete")}
                </button>
              ) : (
                <span className="flex items-center gap-2" role="alertdialog" aria-label={t("تأكيد المسح", "Confirm delete")}>
                  <span className="text-red-200">{t("تمسحه فعلاً؟", "Delete it?")}</span>
                  <button type="button" onClick={remove} disabled={busy !== null} className="px-2 py-0.5 rounded bg-red-500 text-white font-bold" data-testid="confirm-delete">
                    {busy === "delete" ? "…" : t("أيوه", "Yes")}
                  </button>
                  <button type="button" onClick={() => setConfirmDelete(false)} className="text-white/60">{t("لا", "No")}</button>
                </span>
              )}
            </>
          )}
        </div>
      )}

      {error && <p role="alert" className="mt-2 text-xs text-red-300 bg-red-500/10 rounded px-2 py-1">{error}</p>}
    </div>
  );
}
