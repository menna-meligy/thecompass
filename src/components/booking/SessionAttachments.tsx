"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale } from "next-intl";
import {
  Paperclip,
  UploadCloud,
  FileText,
  FileImage,
  FileSpreadsheet,
  Presentation,
  Download,
  Trash2,
  Loader2,
  AlertCircle,
  X,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/Card";
import Button from "@/components/ui/Button";

/**
 * Documents shared on a session, from both sides.
 *
 * A mentee books a session and wants to hand over a CV draft before it, or a
 * worksheet the mentor asked for; a mentor wants to leave a reading or a
 * follow-up exercise after it. Neither of those is "notes" — they're files —
 * so this is its own shared timeline rather than another text box bolted onto
 * the existing mentor-notes / client-notes pair. Both sides see every
 * attachment on the booking; each can only remove their own.
 */

interface Uploader {
  full_name?: string | null;
  email?: string | null;
}

interface Attachment {
  id: string;
  uploaded_by: string;
  role: "mentee" | "mentor";
  file_url: string;
  file_name: string;
  file_type: string | null;
  file_size: number | null;
  note: string | null;
  created_at: string;
  uploader?: Uploader | Uploader[] | null;
}

interface Props {
  bookingId: string;
  /** Which side of this booking the viewer is on — decides the upload label and badge colors. */
  viewerRole: "mentee" | "mentor";
  viewerId: string;
  locale?: "ar" | "en";
  className?: string;
}

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp,.doc,.docx,.xls,.xlsx,.ppt,.pptx";

function fileIcon(type: string | null) {
  if (!type) return FileText;
  if (type.startsWith("image/")) return FileImage;
  if (type.includes("spreadsheet") || type.includes("excel")) return FileSpreadsheet;
  if (type.includes("presentation") || type.includes("powerpoint")) return Presentation;
  return FileText;
}

function formatSize(bytes: number | null): string {
  if (!bytes) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function uploaderName(a: Attachment, isAr: boolean): string {
  const u = Array.isArray(a.uploader) ? a.uploader[0] : a.uploader;
  const name = u?.full_name || u?.email;
  if (name) return name;
  return a.role === "mentor" ? (isAr ? "المرشد" : "Your mentor") : isAr ? "العميل" : "The client";
}

export default function SessionAttachments({ bookingId, viewerRole, viewerId, locale: propLocale, className }: Props) {
  const defaultLocale = useLocale();
  const locale = (propLocale || defaultLocale) as "ar" | "en";
  const isAr = locale === "ar";

  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [note, setNote] = useState("");
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setLoading(true);
        const res = await fetch(`/api/session-attachments?booking_id=${bookingId}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!cancelled) setAttachments(data.attachments ?? []);
        if (!cancelled) setError(null);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : (isAr ? "تعذر تحميل المرفقات" : "Couldn't load attachments"));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingId]);

  const pickFile = (f: File | null) => {
    setUploadError(null);
    if (!f) {
      setFile(null);
      return;
    }
    if (f.size > MAX_FILE_BYTES) {
      setUploadError(isAr ? "الملف أكبر من 4 ميجا" : "File is larger than 4MB");
      return;
    }
    setFile(f);
  };

  const handleUpload = async () => {
    if (!file) return;
    try {
      setUploading(true);
      setUploadError(null);
      const form = new FormData();
      form.append("booking_id", bookingId);
      form.append("file", file);
      if (note.trim()) form.append("note", note.trim());

      const res = await fetch("/api/session-attachments", { method: "POST", body: form });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      const created: Attachment = await res.json();
      setAttachments((prev) => [...prev, created]);
      setFile(null);
      setNote("");
      if (fileRef.current) fileRef.current.value = "";
    } catch (err) {
      setUploadError(
        err instanceof Error && err.message === "file_too_large"
          ? isAr ? "الملف أكبر من 4 ميجا" : "File is larger than 4MB"
          : err instanceof Error && err.message === "unsupported_type"
          ? isAr ? "نوع الملف غير مدعوم" : "That file type isn't supported"
          : isAr ? "حصل خطأ أثناء الرفع" : "Something went wrong uploading"
      );
    } finally {
      setUploading(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      setDeletingId(id);
      const res = await fetch(`/api/session-attachments?id=${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setAttachments((prev) => prev.filter((a) => a.id !== id));
    } catch {
      setError(isAr ? "تعذر حذف المرفق" : "Couldn't delete the attachment");
    } finally {
      setDeletingId(null);
    }
  };

  const uploadLabel = isAr
    ? viewerRole === "mentor"
      ? "ارفق مستند للعميل"
      : "ارفق مستند لمرشدك"
    : viewerRole === "mentor"
    ? "Attach a document for the client"
    : "Attach a document for your mentor";

  if (loading) {
    return (
      <Card variant="default" className={`animate-pulse ${className ?? ""}`}>
        <CardContent className="py-8">
          <div className="flex items-center justify-center gap-2">
            <Loader2 className="h-5 w-5 animate-spin text-[#F59E0B]" />
            <span className="text-sm text-white/60">{isAr ? "جاري التحميل..." : "Loading..."}</span>
          </div>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card variant="default" dir={isAr ? "rtl" : "ltr"} className={className}>
      <CardHeader>
        <div className="flex items-center justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Paperclip className="h-5 w-5 text-[#F59E0B]" />
              {isAr ? "مستندات الجلسة" : "Session documents"}
            </CardTitle>
            <CardDescription className="mt-1">
              {isAr
                ? "شارك ملفات مع مرشدك أو عميلك، مع ملاحظة قصيرة"
                : "Share files with your mentor or client, with a short note"}
            </CardDescription>
          </div>
          {attachments.length > 0 && (
            <span className="flex-shrink-0 text-xs font-bold px-2.5 py-1 rounded-full bg-[rgba(245,158,11,0.15)] text-[#F59E0B]">
              {attachments.length}
            </span>
          )}
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {error && (
          <div className="flex items-start gap-3 p-3 rounded-lg bg-red-500/10 border border-red-500/20">
            <AlertCircle className="h-5 w-5 text-red-400 flex-shrink-0 mt-0.5" />
            <p className="text-sm text-red-200/80">{error}</p>
          </div>
        )}

        {attachments.length === 0 ? (
          <div className="text-center py-6">
            <Paperclip className="h-8 w-8 text-white/20 mx-auto mb-2" />
            <p className="text-sm text-white/50">
              {isAr ? "لا يوجد مستندات مشتركة لسه" : "No documents shared yet"}
            </p>
          </div>
        ) : (
          <ul className="space-y-2.5">
            {attachments.map((a) => {
              const Icon = fileIcon(a.file_type);
              const isMine = a.uploaded_by === viewerId;
              const isFromMentor = a.role === "mentor";
              return (
                <li
                  key={a.id}
                  className="flex items-start gap-3 p-3 rounded-lg bg-white/5 border border-white/10"
                >
                  <div
                    className={`flex-shrink-0 h-9 w-9 rounded-lg flex items-center justify-center ${
                      isFromMentor ? "bg-[rgba(245,158,11,0.15)]" : "bg-[rgba(59,130,246,0.15)]"
                    }`}
                  >
                    <Icon className={`h-[18px] w-[18px] ${isFromMentor ? "text-[#F59E0B]" : "text-[#60A5FA]"}`} />
                  </div>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <a
                        href={a.file_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        download={a.file_name}
                        className="text-sm font-semibold text-white hover:text-[#F59E0B] transition-colors truncate flex items-center gap-1.5"
                      >
                        {a.file_name}
                        <Download className="h-3 w-3 flex-shrink-0 opacity-60" />
                      </a>
                      {a.file_size != null && (
                        <span className="text-xs text-white/35 flex-shrink-0">{formatSize(a.file_size)}</span>
                      )}
                    </div>

                    {a.note && (
                      <p className="text-sm text-white/70 leading-relaxed mt-1.5 whitespace-pre-wrap">{a.note}</p>
                    )}

                    <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                      <span
                        className={`text-[0.7rem] px-1.5 py-0.5 rounded font-medium ${
                          isFromMentor ? "bg-[rgba(245,158,11,0.15)] text-[#F59E0B]" : "bg-[rgba(59,130,246,0.15)] text-[#60A5FA]"
                        }`}
                      >
                        {uploaderName(a, isAr)}
                      </span>
                      <span className="text-xs text-white/35">
                        {new Date(a.created_at).toLocaleDateString(isAr ? "ar-EG" : "en-US", {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  </div>

                  {isMine && (
                    <button
                      onClick={() => handleDelete(a.id)}
                      disabled={deletingId === a.id}
                      title={isAr ? "حذف" : "Delete"}
                      className="flex-shrink-0 p-1.5 rounded-lg text-white/30 hover:text-red-400 hover:bg-red-500/10 transition-colors disabled:opacity-40"
                    >
                      {deletingId === a.id ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Trash2 className="h-4 w-4" />
                      )}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {/* Composer */}
        <div className="pt-3 border-t border-white/10 space-y-3">
          <div
            onClick={() => fileRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              pickFile(e.dataTransfer.files?.[0] ?? null);
            }}
            className={`flex items-center gap-3 p-3.5 rounded-lg border-2 border-dashed cursor-pointer transition-colors ${
              dragging
                ? "border-[#F59E0B]/60 bg-[rgba(245,158,11,0.06)]"
                : file
                ? "border-[#F59E0B]/40 bg-[rgba(245,158,11,0.04)]"
                : "border-white/15 hover:border-white/25"
            }`}
          >
            <UploadCloud className="h-5 w-5 text-white/40 flex-shrink-0" />
            <div className="min-w-0 flex-1">
              {file ? (
                <p className="text-sm text-white font-medium truncate">{file.name}</p>
              ) : (
                <>
                  <p className="text-sm text-white/60">{uploadLabel}</p>
                  <p className="text-xs text-white/30 mt-0.5">
                    PDF, Word, Excel, PowerPoint, {isAr ? "أو صورة — حتى 4 ميجا" : "or an image — up to 4MB"}
                  </p>
                </>
              )}
            </div>
            {file && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  pickFile(null);
                  if (fileRef.current) fileRef.current.value = "";
                }}
                className="flex-shrink-0 p-1 rounded-full hover:bg-white/10"
              >
                <X className="h-4 w-4 text-white/50" />
              </button>
            )}
          </div>
          <input
            ref={fileRef}
            type="file"
            accept={ACCEPT}
            className="hidden"
            onChange={(e) => pickFile(e.target.files?.[0] ?? null)}
          />

          {file && (
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={isAr ? "اكتب ملاحظة قصيرة عن المستند (اختياري)..." : "Add a short note about this document (optional)..."}
              dir={isAr ? "rtl" : "ltr"}
              rows={2}
              maxLength={500}
              className="w-full px-3.5 py-2.5 rounded-lg bg-white/5 border border-white/10 text-sm text-white placeholder-white/40 focus:outline-none focus:border-[#F59E0B]/50 transition-colors resize-none"
            />
          )}

          {uploadError && <p className="text-xs text-red-400">{uploadError}</p>}

          {file && (
            <Button
              onClick={handleUpload}
              disabled={uploading}
              loading={uploading}
              variant="primary"
              size="md"
              className="w-full flex items-center justify-center gap-2"
            >
              <Paperclip className="h-4 w-4" />
              {isAr ? "مشاركة المستند" : "Share document"}
            </Button>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
