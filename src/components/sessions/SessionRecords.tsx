"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useLocale } from "next-intl";
import {
  CheckCircle2,
  ChevronDown,
  ClipboardList,
  FileText,
  Loader2,
  MessageSquarePlus,
  NotebookPen,
  Plus,
} from "lucide-react";
import Composer from "./Composer";
import EntryView from "./EntryView";
import { formatCairoWhen, formatISODate } from "@/lib/schedule-dates";
import { offeringTitle, isOfferingType } from "@/lib/offerings";
import { assignmentState, groupThreads, type SessionEntry, type SessionRecord } from "@/lib/session-records";

/**
 * The session record, as a client and their mentor both see it.
 *
 * One card per session, upcoming first. Each card has the same three sections in
 * the same order, so nobody has to learn where things live:
 *
 *   1. Summary      the mentor's write-up. The client can reply and attach files.
 *   2. Assignments  what to do next. The client submits by replying (text, files).
 *   3. Notes        free notes and files from either side, before or after.
 *
 * Everything is a thread: a reply sits under the thing it answers.
 */

interface Props {
  /** The mentor passes the client's id; a client omits it and gets their own. */
  targetUserId?: string;
  viewer: "mentee" | "mentor";
  clientName?: string | null;
  /** Open this session first (the link in an email carries it). */
  focusBookingId?: string | null;
  isAr?: boolean;
}

export default function SessionRecords({ targetUserId, viewer, clientName, focusBookingId, isAr: isArProp }: Props) {
  const locale = useLocale();
  const isAr = isArProp ?? locale === "ar";
  const t = (ar: string, en: string) => (isAr ? ar : en);

  const [sessions, setSessions] = useState<SessionRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const seeded = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/session-records${targetUserId ? `?user_id=${encodeURIComponent(targetUserId)}` : ""}`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      setSessions(data.sessions ?? []);
      setError(null);
    } catch {
      setError(t("مقدرناش نحمّل ملف الجلسات. اعمل ريفريش.", "We couldn't load your sessions. Please refresh."));
      setSessions((s) => s ?? []);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetUserId]);

  useEffect(() => {
    load();
  }, [load]);

  // Decide which cards start open, once: the one an email linked to, else the
  // next upcoming session and the latest past one.
  useEffect(() => {
    if (!sessions || seeded.current) return;
    seeded.current = true;
    const ids = new Set<string>();
    if (focusBookingId && sessions.some((s) => s.booking_id === focusBookingId)) {
      ids.add(focusBookingId);
    } else {
      const up = sessions.find((s) => s.is_upcoming);
      const past = sessions.find((s) => !s.is_upcoming);
      if (up) ids.add(up.booking_id);
      if (past) ids.add(past.booking_id);
    }
    setOpen(ids);
    if (focusBookingId) {
      setTimeout(() => document.getElementById(`session-${focusBookingId}`)?.scrollIntoView({ behavior: "smooth", block: "start" }), 50);
    }
  }, [sessions, focusBookingId]);

  const openAssignments = useMemo(
    () =>
      (sessions ?? []).reduce(
        (n, s) => n + s.entries.filter((e) => e.kind === "assignment" && e.published && assignmentState(e, s.entries) === "open").length,
        0,
      ),
    [sessions],
  );

  if (sessions === null) {
    return (
      <div className="py-16 flex justify-center" role="status" aria-label={t("بنحمّل", "Loading")}>
        <Loader2 className="w-6 h-6 animate-spin text-amber-400" />
      </div>
    );
  }

  const upcoming = sessions.filter((s) => s.is_upcoming);
  const past = sessions.filter((s) => !s.is_upcoming);

  return (
    <div dir={isAr ? "rtl" : "ltr"} className="space-y-6 max-w-4xl" data-testid="session-records">
      {error && (
        <p role="alert" className="text-sm text-red-300 bg-red-500/10 rounded-lg px-3 py-2">
          {error}
        </p>
      )}

      {sessions.length === 0 ? (
        <div className="rounded-xl border border-white/10 bg-white/[0.03] px-6 py-12 text-center space-y-3" data-testid="records-empty">
          <NotebookPen className="w-8 h-8 mx-auto text-amber-400/60" />
          <p className="text-white/80 font-semibold">
            {viewer === "mentee"
              ? t("جلساتك هتظهر هنا أول ما تتأكد", "Your sessions will appear here once they're confirmed")
              : t("مفيش جلسات مؤكدة للعميل ده لسه", "This client has no confirmed sessions yet")}
          </p>
          {viewer === "mentee" && (
            <>
              <p className="text-white/45 text-sm max-w-md mx-auto">
                {t(
                  "لكل جلسة ملف بيجمع ملخص المرشد والواجبات وملاحظاتك وملفاتك في مكان واحد.",
                  "Every session gets a file that keeps your mentor's summary, assignments, your notes and your files in one place.",
                )}
              </p>
              <Link href={`/${isAr ? "ar" : "en"}/workshops`} className="inline-block px-4 py-2 rounded-lg bg-amber-500 text-slate-900 text-sm font-bold">
                {t("احجز جلسة", "Book a session")}
              </Link>
            </>
          )}
        </div>
      ) : (
        <>
          {viewer === "mentee" && openAssignments > 0 && (
            <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100 flex items-center gap-2" data-testid="open-assignments">
              <ClipboardList className="w-4 h-4 shrink-0" />
              {t(
                `عندك ${openAssignments} ${openAssignments === 1 ? "واجب" : "واجبات"} لسه متسلّمتش.`,
                `You have ${openAssignments} assignment${openAssignments === 1 ? "" : "s"} still to submit.`,
              )}
            </div>
          )}

          {upcoming.length > 0 && (
            <Group title={t("الجلسات الجاية", "Upcoming sessions")}>
              {upcoming.map((s) => (
                <SessionCard key={s.booking_id} s={s} {...{ viewer, isAr, clientName, load }} open={open.has(s.booking_id)} toggle={() => toggle(setOpen, s.booking_id)} />
              ))}
            </Group>
          )}
          {past.length > 0 && (
            <Group title={t("الجلسات اللي عدّت", "Past sessions")}>
              {past.map((s) => (
                <SessionCard key={s.booking_id} s={s} {...{ viewer, isAr, clientName, load }} open={open.has(s.booking_id)} toggle={() => toggle(setOpen, s.booking_id)} />
              ))}
            </Group>
          )}
        </>
      )}
    </div>
  );
}

function toggle(set: React.Dispatch<React.SetStateAction<Set<string>>>, id: string) {
  set((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <h3 className="text-xs font-bold tracking-widest uppercase text-white/40">{title}</h3>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

// ── one session ────────────────────────────────────────────────────────────
interface CardProps {
  s: SessionRecord;
  viewer: "mentee" | "mentor";
  isAr: boolean;
  clientName?: string | null;
  open: boolean;
  toggle: () => void;
  load: () => void;
}

function SessionCard({ s, viewer, isAr, clientName, open, toggle, load }: CardProps) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  const threads = groupThreads(s.entries);
  const openAssign = threads.assignments.filter((a) => a.entry.published && assignmentState(a.entry, s.entries) === "open").length;
  const title = offeringTitle(isOfferingType(s.offering_type) ? s.offering_type : "career", s.title_ar || s.title_en ? { title_ar: s.title_ar ?? "", title_en: s.title_en ?? "" } : null, isAr);
  const drafts = s.entries.filter((e) => !e.published).length;

  return (
    <article id={`session-${s.booking_id}`} data-testid="session-card" data-booking={s.booking_id} className="rounded-xl border border-white/10 bg-[rgba(13,21,38,0.7)] overflow-hidden">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="w-full flex items-start gap-3 px-4 py-3.5 text-start hover:bg-white/[0.03]"
      >
        <div className="flex-1 min-w-0 space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <h4 className="text-white font-bold text-sm">{title}</h4>
            {s.number && s.total && s.total > 1 && (
              <Chip tone="amber" testid="session-number">
                {t(`الجلسة ${s.number} من ${s.total}`, `Session ${s.number} of ${s.total}`)}
              </Chip>
            )}
            <Chip tone={s.is_upcoming ? "sky" : "slate"}>{s.is_upcoming ? t("جاية", "Upcoming") : s.status === "attended" || s.status === "completed" ? t("حضرتها", "Attended") : t("عدّت", "Past")}</Chip>
          </div>
          <p className="text-xs text-white/55">{formatCairoWhen(s.starts_at, isAr, true)}</p>
          <div className="flex items-center gap-2 flex-wrap">
            {threads.summary?.entry.published ? (
              <Chip tone="green">{t("فيه ملخص ✓", "Summary ✓")}</Chip>
            ) : (
              !s.is_upcoming && <Chip tone="slate">{viewer === "mentee" ? t("الملخص لسه", "Summary pending") : t("محتاج ملخص", "Needs a summary")}</Chip>
            )}
            {threads.assignments.length > 0 &&
              (openAssign > 0 ? (
                <Chip tone="amber">{t(`${openAssign} واجب مفتوح`, `${openAssign} open assignment${openAssign === 1 ? "" : "s"}`)}</Chip>
              ) : (
                <Chip tone="green">{t("كل الواجبات اتسلّمت ✓", "All assignments submitted ✓")}</Chip>
              ))}
            {viewer === "mentor" && drafts > 0 && <Chip tone="slate">{t(`${drafts} مسودة`, `${drafts} draft${drafts === 1 ? "" : "s"}`)}</Chip>}
          </div>
        </div>
        <ChevronDown className={`w-4 h-4 mt-1 text-white/40 transition-transform ${open ? "rotate-180" : ""}`} />
      </button>

      {open && (
        <div className="border-t border-white/10 px-4 py-4 space-y-6">
          <SummarySection s={s} threads={threads} {...{ viewer, isAr, clientName, load }} />
          <AssignmentsSection s={s} threads={threads} {...{ viewer, isAr, clientName, load }} />
          <NotesSection s={s} threads={threads} {...{ viewer, isAr, clientName, load }} />
        </div>
      )}
    </article>
  );
}

type Threads = ReturnType<typeof groupThreads>;
interface SectionProps {
  s: SessionRecord;
  threads: Threads;
  viewer: "mentee" | "mentor";
  isAr: boolean;
  clientName?: string | null;
  load: () => void;
}

function SectionTitle({ icon, children, hint }: { icon: React.ReactNode; children: React.ReactNode; hint?: string }) {
  return (
    <div className="mb-2">
      <h5 className="flex items-center gap-2 text-sm font-bold text-white">
        <span className="text-amber-400">{icon}</span>
        {children}
      </h5>
      {hint && <p className="text-xs text-white/40 mt-0.5">{hint}</p>}
    </div>
  );
}

function SummarySection({ s, threads, viewer, isAr, clientName, load }: SectionProps) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  const summary = threads.summary;
  return (
    <section data-testid="section-summary">
      <SectionTitle icon={<FileText className="w-4 h-4" />}>{t("ملخص الجلسة", "Session summary")}</SectionTitle>
      {summary ? (
        <Thread root={summary.entry} replies={summary.replies} s={s} {...{ viewer, isAr, clientName, load }} replyLabel={t("ردّ على الملخص", "Reply to the summary")} />
      ) : viewer === "mentor" ? (
        <Composer
          bookingId={s.booking_id}
          kind="summary"
          isAr={isAr}
          allowDraft
          placeholder={t("اكتب ملخص الجلسة: اللي اتناقش، اللي اتوصلتوله، والخطوات الجاية…", "Write the session summary: what you discussed, what you decided, and the next steps…")}
          submitLabel={t("انشر الملخص", "Publish summary")}
          onSent={load}
        />
      ) : (
        <p className="text-sm text-white/40 bg-white/[0.03] rounded-lg px-3 py-2.5">
          {s.is_upcoming
            ? t("المرشد هيكتب ملخص الجلسة بعدها، وهتلاقيه هنا وهنبعتلك إيميل.", "Your mentor will write a summary after the session. You'll find it here and we'll email you.")
            : t("المرشد لسه مكتبش ملخص الجلسة دي. هتلاقيه هنا وهنبعتلك إيميل أول ما يتنشر.", "Your mentor hasn't written this session's summary yet. It will appear here and we'll email you.")}
        </p>
      )}
    </section>
  );
}

function AssignmentsSection({ s, threads, viewer, isAr, clientName, load }: SectionProps) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  const [adding, setAdding] = useState(false);
  return (
    <section data-testid="section-assignments">
      <SectionTitle
        icon={<ClipboardList className="w-4 h-4" />}
        hint={viewer === "mentee" ? t("سلّم الواجب بالرد عليه: اكتب أو ارفع ملف.", "Submit an assignment by replying to it: write something or attach a file.") : undefined}
      >
        {t("الواجبات", "Assignments")}
      </SectionTitle>

      {threads.assignments.length === 0 && viewer === "mentee" && (
        <p className="text-sm text-white/40 bg-white/[0.03] rounded-lg px-3 py-2.5">
          {s.is_upcoming
            ? t("لو المرشد ضاف واجبات بعد الجلسة هتلاقيها هنا.", "If your mentor sets assignments after the session, they'll appear here.")
            : t("مفيش واجبات على الجلسة دي.", "No assignments for this session.")}
        </p>
      )}

      <div className="space-y-3">
        {threads.assignments.map(({ entry, replies }) => (
          <Thread
            key={entry.id}
            root={entry}
            replies={replies}
            s={s}
            {...{ viewer, isAr, clientName, load }}
            replyLabel={viewer === "mentee" ? t("سلّم أو ردّ", "Submit or reply") : t("ردّ", "Reply")}
            assignment
          />
        ))}
      </div>

      {viewer === "mentor" &&
        (adding ? (
          <div className="mt-3">
            <Composer
              bookingId={s.booking_id}
              kind="assignment"
              isAr={isAr}
              allowDraft
              allowDue
              autoFocus
              placeholder={t("اوصف الواجب…", "Describe the assignment…")}
              submitLabel={t("انشر الواجب", "Publish assignment")}
              onSent={() => { setAdding(false); load(); }}
              onCancel={() => setAdding(false)}
            />
          </div>
        ) : (
          <button type="button" onClick={() => setAdding(true)} className="mt-3 flex items-center gap-1.5 text-xs font-bold text-amber-300 hover:text-amber-200" data-testid="add-assignment">
            <Plus className="w-3.5 h-3.5" /> {t("ضيف واجب", "Add an assignment")}
          </button>
        ))}
    </section>
  );
}

function NotesSection({ s, threads, viewer, isAr, clientName, load }: SectionProps) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  return (
    <section data-testid="section-notes">
      <SectionTitle
        icon={<NotebookPen className="w-4 h-4" />}
        hint={
          viewer === "mentee"
            ? s.is_upcoming
              ? t("ابعت للمرشد أسئلتك أو ملفاتك قبل الجلسة.", "Send your mentor questions or files before the session.")
              : t("أي ملاحظة أو ملف عايز تشاركه مع المرشد.", "Any note or file you'd like to share with your mentor.")
            : undefined
        }
      >
        {t("ملاحظات وملفات", "Notes & files")}
      </SectionTitle>

      <div className="space-y-3">
        {threads.notes.map(({ entry, replies }) => (
          <Thread key={entry.id} root={entry} replies={replies} s={s} {...{ viewer, isAr, clientName, load }} replyLabel={t("ردّ", "Reply")} />
        ))}
      </div>

      <div className={threads.notes.length ? "mt-3" : ""}>
        <Composer
          bookingId={s.booking_id}
          kind="note"
          isAr={isAr}
          placeholder={viewer === "mentee" ? t("اكتب ملاحظة أو سؤال للمرشد…", "Write a note or question for your mentor…") : t("اكتب ملاحظة للعميل…", "Write a note for the client…")}
          submitLabel={t("ابعت", "Send")}
          onSent={load}
        />
      </div>
    </section>
  );
}

// ── a root entry with its replies and a way to answer ──────────────────────
function Thread({
  root,
  replies,
  s,
  viewer,
  isAr,
  clientName,
  load,
  replyLabel,
  assignment,
}: {
  root: SessionEntry;
  replies: SessionEntry[];
  s: SessionRecord;
  viewer: "mentee" | "mentor";
  isAr: boolean;
  clientName?: string | null;
  load: () => void;
  replyLabel: string;
  assignment?: boolean;
}) {
  const t = (ar: string, en: string) => (isAr ? ar : en);
  const [replying, setReplying] = useState(false);
  const state = assignment ? assignmentState(root, [root, ...replies]) : null;
  // A reply answers the other side. You can't reply to yourself, unless they
  // already answered you: then it's a conversation and you can carry on.
  const canReply = root.published && (!root.mine || replies.length > 0);

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo" }).format(new Date());
  const overdue = assignment && state === "open" && root.due_date && root.due_date < today;

  return (
    <div className="space-y-2" data-testid="thread">
      {assignment && (
        <div className="flex items-center gap-2 flex-wrap text-xs">
          {root.published &&
            (state === "submitted" ? (
              <Chip tone="green" testid="assignment-state">
                <CheckCircle2 className="w-3 h-3" /> {t("اتسلّم", "Submitted")}
              </Chip>
            ) : (
              <Chip tone={overdue ? "red" : "amber"} testid="assignment-state">
                {overdue ? t("فات ميعاده", "Overdue") : t("مفتوح", "Open")}
              </Chip>
            ))}
          {root.due_date && (
            <span className={overdue ? "text-red-300" : "text-white/50"} data-testid="due">
              {t("آخر ميعاد", "Due")}: {formatISODate(root.due_date, isAr)}
            </span>
          )}
        </div>
      )}

      <EntryView entry={root} isAr={isAr} viewer={viewer} clientName={clientName} onChanged={load} />

      {replies.length > 0 && (
        <div className="ms-4 ps-3 border-s-2 border-white/10 space-y-2" data-testid="replies">
          {replies.map((r) => (
            <EntryView key={r.id} entry={r} isReply isAr={isAr} viewer={viewer} clientName={clientName} onChanged={load} />
          ))}
        </div>
      )}

      {canReply &&
        (replying ? (
          <div className="ms-4 ps-3 border-s-2 border-amber-400/30">
            <Composer
              bookingId={s.booking_id}
              kind="reply"
              parentId={root.id}
              compact
              autoFocus
              isAr={isAr}
              placeholder={t("اكتب ردك…", "Write your reply…")}
              submitLabel={t("ابعت الرد", "Send reply")}
              onSent={() => { setReplying(false); load(); }}
              onCancel={() => setReplying(false)}
            />
          </div>
        ) : (
          <button type="button" onClick={() => setReplying(true)} className="ms-4 flex items-center gap-1.5 text-xs font-bold text-amber-300 hover:text-amber-200" data-testid="reply-button">
            <MessageSquarePlus className="w-3.5 h-3.5" /> {replyLabel}
          </button>
        ))}
    </div>
  );
}

function Chip({ tone, children, testid }: { tone: "amber" | "green" | "sky" | "slate" | "red"; children: React.ReactNode; testid?: string }) {
  const tones = {
    amber: "bg-amber-500/15 text-amber-200",
    green: "bg-emerald-500/15 text-emerald-200",
    sky: "bg-sky-500/15 text-sky-200",
    slate: "bg-white/10 text-white/60",
    red: "bg-red-500/15 text-red-200",
  } as const;
  return (
    <span data-testid={testid} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold ${tones[tone]}`}>
      {children}
    </span>
  );
}
