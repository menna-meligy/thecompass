"use client";

import { useRef, useState } from "react";
import { Loader2, Paperclip, Send, X } from "lucide-react";
import {
  FILE_ACCEPT,
  MAX_BODY_CHARS,
  MAX_FILES_PER_ENTRY,
  MAX_TOTAL_UPLOAD_BYTES,
  checkUploads,
  type EntryKind,
} from "@/lib/session-records";

/**
 * One box for everything a person adds to a session: words, files, or both.
 *
 * It is told what it is writing (a summary, an assignment, a note, a reply) and
 * adapts: assignments get a due date, the mentor's summary and assignments can
 * wait as a draft. Problems are said in words next to the button, never as a
 * silent failure, and nothing is lost if the send fails.
 */

interface Props {
  bookingId: string;
  kind: EntryKind;
  parentId?: string | null;
  isAr: boolean;
  placeholder: string;
  submitLabel: string;
  /** Mentor only: offer "save as a draft" (summary / assignment). */
  allowDraft?: boolean;
  /** Assignments only. */
  allowDue?: boolean;
  /** A smaller version for replies. */
  compact?: boolean;
  onSent: (r: { published: boolean }) => void;
  onCancel?: () => void;
  autoFocus?: boolean;
}

function size(bytes: number) {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
}

const PROBLEMS: Record<string, { ar: string; en: string }> = {
  too_many_files: { ar: `الحد الأقصى ${MAX_FILES_PER_ENTRY} ملفات في المرة.`, en: `You can attach up to ${MAX_FILES_PER_ENTRY} files at a time.` },
  file_too_large: { ar: "الملفات كبيرة. الحد الأقصى 4 ميجا في المرة.", en: "Those files are too large. The limit is 4 MB per post." },
  unsupported_type: { ar: "نوع الملف ده مش مدعوم. ارفع PDF أو صورة أو ملف Office.", en: "That file type isn't supported. Upload a PDF, an image or an Office file." },
  empty_file: { ar: "الملف فاضي.", en: "That file is empty." },
};

export default function Composer({
  bookingId,
  kind,
  parentId,
  isAr,
  placeholder,
  submitLabel,
  allowDraft,
  allowDue,
  compact,
  onSent,
  onCancel,
  autoFocus,
}: Props) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [due, setDue] = useState("");
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pick = useRef<HTMLInputElement>(null);

  const empty = body.trim() === "" && files.length === 0;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());

  function addFiles(list: FileList | null) {
    if (!list) return;
    const next = [...files, ...Array.from(list)];
    const problem = checkUploads(next.map((f) => ({ name: f.name, type: f.type, size: f.size })));
    if (problem) {
      setError(isAr ? PROBLEMS[problem].ar : PROBLEMS[problem].en);
    } else {
      setError(null);
      setFiles(next);
    }
    if (pick.current) pick.current.value = "";
  }

  async function send() {
    if (empty || busy) return;
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("booking_id", bookingId);
      form.set("kind", kind);
      form.set("body", body);
      form.set("locale", isAr ? "ar" : "en");
      if (parentId) form.set("parent_id", parentId);
      if (allowDue && due) form.set("due_date", due);
      if (allowDraft) form.set("publish", draft ? "false" : "true");
      for (const f of files) form.append("files", f);

      const res = await fetch("/api/session-records", { method: "POST", body: form });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        setError(data.message || t("مقدرناش نبعت. جرّب تاني.", "We couldn't send that. Please try again."));
        return; // keep the text and files: nothing is lost
      }
      setBody("");
      setFiles([]);
      setDue("");
      setDraft(false);
      onSent({ published: !!data.published });
    } catch {
      setError(t("تعذر الاتصال بالخادم. اللي كتبته لسه هنا، جرّب تاني.", "Couldn't reach the server. What you wrote is still here: try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`space-y-2 ${compact ? "" : "rounded-xl border border-white/10 bg-black/20 p-3"}`} data-testid={`composer-${kind}`}>
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        autoFocus={autoFocus}
        maxLength={MAX_BODY_CHARS}
        rows={compact ? 2 : 4}
        dir="auto"
        className="w-full rounded-lg bg-white/5 border border-white/10 focus:border-amber-400/60 outline-none px-3 py-2 text-sm text-white placeholder:text-white/35 resize-y"
      />
      {body.length > MAX_BODY_CHARS * 0.8 && (
        <div className="text-xs text-white/40 text-end">{body.length}/{MAX_BODY_CHARS}</div>
      )}

      {files.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label={t("الملفات المرفقة", "Attached files")}>
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className="flex items-center gap-1.5 text-xs bg-white/5 border border-white/10 rounded-lg ps-2 pe-1 py-1 text-white/80">
              <Paperclip className="w-3 h-3" />
              <span className="max-w-[160px] truncate">{f.name}</span>
              <span className="text-white/40">{size(f.size)}</span>
              <button type="button" onClick={() => setFiles(files.filter((_, j) => j !== i))} aria-label={t("شيل الملف", "Remove file")} className="p-0.5 hover:text-red-300">
                <X className="w-3 h-3" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <input ref={pick} type="file" multiple accept={FILE_ACCEPT} onChange={(e) => addFiles(e.target.files)} className="sr-only" id={`pick-${bookingId}-${kind}-${parentId ?? "root"}`} data-testid="file-input" />
        <label
          htmlFor={`pick-${bookingId}-${kind}-${parentId ?? "root"}`}
          className="flex items-center gap-1.5 text-xs font-bold text-white/70 hover:text-amber-300 cursor-pointer px-2 py-1.5 rounded-lg border border-white/10"
        >
          <Paperclip className="w-3.5 h-3.5" />
          {t("ارفع ملف", "Attach a file")}
          <span className="font-normal text-white/35">
            {t(`(حتى ${MAX_TOTAL_UPLOAD_BYTES / 1048576} ميجا)`, `(up to ${MAX_TOTAL_UPLOAD_BYTES / 1048576} MB)`)}
          </span>
        </label>

        {allowDue && (
          <label className="flex items-center gap-1.5 text-xs text-white/60">
            {t("آخر ميعاد للتسليم", "Due date")}
            <input
              type="date"
              value={due}
              min={today}
              onChange={(e) => setDue(e.target.value)}
              className="rounded-md bg-white/5 border border-white/10 px-2 py-1 text-xs text-white"
              data-testid="due-date"
            />
          </label>
        )}

        {allowDraft && (
          <label className="flex items-center gap-1.5 text-xs text-white/60 cursor-pointer">
            <input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} data-testid="draft-toggle" />
            {t("احفظ كمسودة (العميل مش هيشوفها)", "Save as a draft (the client won't see it)")}
          </label>
        )}

        <div className="ms-auto flex gap-2">
          {onCancel && (
            <button type="button" onClick={onCancel} disabled={busy} className="px-3 py-1.5 rounded-lg text-xs font-bold text-white/60 hover:text-white">
              {t("إلغاء", "Cancel")}
            </button>
          )}
          <button
            type="button"
            onClick={send}
            disabled={empty || busy}
            className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-amber-500 text-slate-900 text-sm font-bold disabled:opacity-40"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5 rtl:-scale-x-100" />}
            {draft && allowDraft ? t("احفظ المسودة", "Save draft") : submitLabel}
          </button>
        </div>
      </div>

      {error && (
        <p role="alert" className="text-sm text-red-300 bg-red-500/10 rounded-lg px-3 py-2">
          {error}
        </p>
      )}
    </div>
  );
}
