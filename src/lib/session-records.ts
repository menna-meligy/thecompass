/**
 * The session record: notes, summaries, assignments and files shared between a
 * client and their mentor, one record per session.
 *
 * The rules live in Postgres (see supabase/session_records_migration.sql); this
 * file holds the shapes, the upload limits and the human wording of each answer.
 */

export type EntryKind = "summary" | "assignment" | "note" | "reply";
export type AuthorRole = "mentor" | "mentee";

export interface EntryFile {
  id: string;
  name: string;
  content_type: string | null;
  size_bytes: number | null;
  /** Short-lived signed link, added by the API. Null if it could not be signed. */
  url?: string | null;
}

export interface SessionEntry {
  id: string;
  kind: EntryKind;
  author_id: string;
  author_role: AuthorRole;
  author_name: string | null;
  /** Written by the person looking at it. */
  mine: boolean;
  body: string;
  /** YYYY-MM-DD, assignments only. */
  due_date: string | null;
  /** The entry this answers; null for top-level entries. */
  parent_id: string | null;
  /** False = a draft only the mentor can see. */
  published: boolean;
  edited_at: string | null;
  created_at: string;
  files: EntryFile[];
}

export interface SessionRecord {
  booking_id: string;
  status: string;
  offering_type: string | null;
  workshop_id: string | null;
  title_ar: string | null;
  title_en: string | null;
  is_continuation: boolean;
  starts_at: string | null;
  is_upcoming: boolean;
  date: string | null;
  start_time: string | null;
  end_time: string | null;
  /** Workshop bundles only: "session 2 of 4". */
  number: number | null;
  total: number | null;
  entries: SessionEntry[];
}

// ── uploads ───────────────────────────────────────────────────────────────
/** Under Vercel's 4.5MB request-body ceiling, with headroom for the form fields. */
export const MAX_TOTAL_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_FILES_PER_ENTRY = 5;
export const MAX_BODY_CHARS = 5000;

export const ALLOWED_FILE_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "text/plain",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

/** For the file picker's `accept`. */
export const FILE_ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp,.txt,.doc,.docx,.xls,.xlsx,.ppt,.pptx";

/** A name that is safe in a storage path: ASCII only, no separators. */
export function safeFileName(name: string): string {
  const cleaned = (name || "file").replace(/[^a-zA-Z0-9._-]/g, "_").replace(/_{2,}/g, "_");
  const trimmed = cleaned.replace(/^[._]+/, "").slice(-80);
  return trimmed || "file";
}

/** The name to show people: keep their wording, drop anything that breaks a UI. */
export function displayFileName(name: string): string {
  return (name || "file").replace(/[\u0000-\u001f\\/]/g, "_").slice(0, 200);
}

export type UploadProblem = "too_many_files" | "file_too_large" | "unsupported_type" | "empty_file";

/** Checks a set of uploads before anything is stored. Null means fine. */
export function checkUploads(files: { name: string; type: string; size: number }[]): UploadProblem | null {
  if (files.length > MAX_FILES_PER_ENTRY) return "too_many_files";
  let total = 0;
  for (const f of files) {
    if (f.size <= 0) return "empty_file";
    if (!ALLOWED_FILE_TYPES.has(f.type)) return "unsupported_type";
    total += f.size;
  }
  if (total > MAX_TOTAL_UPLOAD_BYTES) return "file_too_large";
  return null;
}

// ── answers ────────────────────────────────────────────────────────────────
const MESSAGES: Record<string, { ar: string; en: string; status: number }> = {
  bad_request: { ar: "الطلب ناقص.", en: "That request is incomplete.", status: 400 },
  no_booking: { ar: "الجلسة مش موجودة.", en: "Session not found.", status: 404 },
  no_entry: { ar: "ده مش موجود (يمكن اتمسح).", en: "That no longer exists.", status: 404 },
  no_file: { ar: "الملف مش موجود.", en: "File not found.", status: 404 },
  forbidden: { ar: "مش مسموحلك بده.", en: "You can't do that.", status: 403 },
  forbidden_kind: {
    ar: "الملخص والواجبات بيكتبهم المرشد بس. تقدر ترد عليهم.",
    en: "Only your mentor writes summaries and assignments. You can reply to them.",
    status: 403,
  },
  booking_not_active: {
    ar: "الجلسة دي مش مؤكدة أو اتلغت، فمينفعش نضيف عليها.",
    en: "This session isn't confirmed or was cancelled, so nothing can be added.",
    status: 409,
  },
  empty: { ar: "اكتب حاجة أو ارفع ملف.", en: "Write something or attach a file.", status: 400 },
  too_long: {
    ar: `الكلام طويل. الحد الأقصى ${MAX_BODY_CHARS} حرف.`,
    en: `That's too long. The limit is ${MAX_BODY_CHARS} characters.`,
    status: 400,
  },
  too_many_files: {
    ar: `الحد الأقصى ${MAX_FILES_PER_ENTRY} ملفات في المرة.`,
    en: `You can attach up to ${MAX_FILES_PER_ENTRY} files at a time.`,
    status: 400,
  },
  file_too_large: {
    ar: "الملفات كبيرة. الحد الأقصى 4 ميجا في المرة.",
    en: "Those files are too large. The limit is 4 MB per post.",
    status: 413,
  },
  unsupported_type: {
    ar: "نوع الملف ده مش مدعوم. ارفع PDF أو صورة أو ملف Office.",
    en: "That file type isn't supported. Upload a PDF, an image or an Office file.",
    status: 415,
  },
  empty_file: { ar: "الملف فاضي.", en: "That file is empty.", status: 400 },
  bad_file: { ar: "الملف مش مقبول.", en: "That file wasn't accepted.", status: 400 },
  bad_parent: {
    ar: "مينفعش نرد على ده.",
    en: "You can't reply to that.",
    status: 409,
  },
  bad_due_date: {
    ar: "ميعاد التسليم لازم يكون النهاردة أو بعده، وللواجبات بس.",
    en: "A due date must be today or later, and only on assignments.",
    status: 400,
  },
  summary_exists: {
    ar: "الجلسة دي ليها ملخص بالفعل. عدّله بدل ما تكتب تاني.",
    en: "This session already has a summary. Edit it instead.",
    status: 409,
  },
  has_replies: {
    ar: "عليه ردود، فمينفعش يتمسح. تقدر تعدّله.",
    en: "It has replies, so it can't be deleted. You can edit it.",
    status: 409,
  },
  cannot_unpublish: {
    ar: "اتنشر بالفعل ومينفعش يرجع مسودة.",
    en: "It's published and can't go back to a draft.",
    status: 409,
  },
  upload_failed: {
    ar: "مقدرناش نرفع الملف. جرّب تاني.",
    en: "We couldn't upload the file. Please try again.",
    status: 500,
  },
};

export function recordFailure(code: string, isAr: boolean) {
  const m = MESSAGES[code] ?? {
    ar: "حصلت مشكلة. حاول تاني.",
    en: "Something went wrong. Please try again.",
    status: 500,
  };
  return { body: { error: code, message: isAr ? m.ar : m.en }, status: m.status };
}

/** Unreplied-to assignments, for a badge: an assignment is "submitted" once the client replied. */
export function assignmentState(entry: SessionEntry, all: SessionEntry[]): "open" | "submitted" {
  const answered = all.some((e) => e.parent_id === entry.id && e.author_role === "mentee");
  return answered ? "submitted" : "open";
}

/** Threads: top-level entries in order, each with its replies. */
export function groupThreads(entries: SessionEntry[]) {
  const replies = new Map<string, SessionEntry[]>();
  for (const e of entries) {
    if (e.parent_id) replies.set(e.parent_id, [...(replies.get(e.parent_id) ?? []), e]);
  }
  const roots = entries.filter((e) => !e.parent_id);
  const byKind = (k: EntryKind) => roots.filter((e) => e.kind === k).map((e) => ({ entry: e, replies: replies.get(e.id) ?? [] }));
  return {
    summary: byKind("summary")[0] ?? null,
    assignments: byKind("assignment"),
    notes: byKind("note"),
  };
}
