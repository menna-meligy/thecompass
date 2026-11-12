"use client";

import { useState, useEffect, useCallback } from "react";
import { StickyNote } from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import HorizontalRoadmap from "./HorizontalRoadmap";
import type { SessionMilestone } from "./HorizontalRoadmap";
import SessionRecords from "@/components/sessions/SessionRecords";
import KanbanBoard from "./KanbanBoard";

export type Status = "todo" | "in_progress" | "done";
export interface TaskStep {
  id: string;
  title: string;
  done: boolean;
}
export interface Task {
  id: string;
  title: string;
  icon: string;
  status: Status;
  position: number;
  pinned?: boolean; // registration node — can't be deleted/moved
  steps?: TaskStep[]; // this task's own mini-roadmap
}

const STORAGE_KEY = "albosla_kanban_v2";
const REGISTRATION_TASK: Task = {
  id: "reg-node",
  title: "Joined The Compass",
  icon: "◎",
  status: "done",
  position: 0,
  pinned: true,
};

function loadLocal(): Task[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [REGISTRATION_TASK];
    const parsed = JSON.parse(raw) as Task[];
    if (!parsed.find((t) => t.id === "reg-node")) {
      return [REGISTRATION_TASK, ...parsed];
    }
    return parsed;
  } catch {
    return [REGISTRATION_TASK];
  }
}

interface Props {
  userId: string;
  locale: string;
  isAdmin?: boolean;
  targetUserId?: string;
  clientName?: string;
  /** Open straight onto a tab — the dashboard links in with ?tab=mentor, emails with ?tab=sessions. */
  initialTab?: "mentee" | "mentor" | "sessions";
  /** Sessions tab: open this session's card (an email links to one). */
  focusBookingId?: string | null;
}

export default function RoadmapClient({ userId, locale, isAdmin = false, targetUserId, clientName, initialTab, focusBookingId }: Props) {
  const isAr = locale === "ar";
  const regTitle = isAr ? "انضميت للبوصلة" : "Joined The Compass";

  // Mentee tasks
  const [menteeTasks, setMenteeTasksState] = useState<Task[]>([REGISTRATION_TASK]);

  // Mentor tasks
  const [mentorTasks, setMentorTasksState] = useState<Task[]>([]);

  // Session milestones from confirmed bookings
  const [sessionMilestones, setSessionMilestones] = useState<SessionMilestone[]>([]);

  const [ready, setReady] = useState(false);
  const [activeTab, setActiveTab] = useState<"mentee" | "mentor" | "sessions">(initialTab ?? "mentee");
  // A failed write used to only reach the console: the card stayed on screen and
  // the mentor walked away believing the note was saved.
  const [saveError, setSaveError] = useState<string | null>(null);

  const supabase = createClient();
  const uid = targetUserId || userId;

  useEffect(() => {
    async function load() {
      // Load mentee tasks (track = 'mentee' or NULL for backwards compat)
      const { data: menteeData, error: menteeError } = await (supabase as any)
        .from("user_tasks")
        .select("*")
        .eq("user_id", uid)
        .or("track.eq.mentee,track.is.null")
        .order("position");

      if (!menteeError && menteeData && menteeData.length > 0) {
        const withReg = menteeData.find((t: Task) => t.id === "reg-node")
          ? menteeData
          : [REGISTRATION_TASK, ...menteeData];
        setMenteeTasksState(withReg);
      } else if (!menteeError) {
        // Nothing stored yet. Anything sitting in this browser was written back
        // when the board saved locally — it never left the device, so the mentor
        // could not see it and it would die with the browser cache. Adopt it
        // into the account once, then it lives in the database like everything
        // else. Only for the client's own board; an admin viewing someone else
        // must never push their local copy onto that person's account.
        const local = loadLocal();
        const strays = local.filter((t) => t.id !== "reg-node");
        if (!isAdmin && !targetUserId && strays.length > 0) {
          for (const task of strays) {
            await (supabase as any).from("user_tasks").upsert(
              {
                id: task.id, user_id: uid, title: task.title, icon: task.icon,
                status: task.status, position: task.position,
                track: "mentee", steps: task.steps ?? [],
              },
              { onConflict: "id" },
            );
          }
        }
        setMenteeTasksState(local);
      }

      // Load mentor tasks
      const { data: mentorData } = await (supabase as any)
        .from("user_tasks")
        .select("*")
        .eq("user_id", uid)
        .eq("track", "mentor")
        .order("position");

      if (mentorData && mentorData.length > 0) {
        setMentorTasksState(mentorData as Task[]);
      }

      // Load confirmed bookings for session milestones
      const { data: confirmedBookings } = await (supabase as any)
        .from("bookings")
        .select("*, session:sessions(*, workshop:workshops(*))")
        .eq("user_id", uid)
        .eq("status", "confirmed");

      if (confirmedBookings && confirmedBookings.length > 0) {
        const milestones: SessionMilestone[] = confirmedBookings.map((booking: {
          id: string;
          session?: {
            starts_at?: string;
            workshop?: { title_ar?: string; title_en?: string };
          };
        }) => {
          const title = (isAr
            ? booking.session?.workshop?.title_ar
            : booking.session?.workshop?.title_en)
            || (isAr ? "جلسة" : "Session");
          return {
            id: booking.id,
            title,
            date: booking.session?.starts_at || new Date().toISOString(),
          };
        });
        setSessionMilestones(milestones);
      }

      setReady(true);
    }
    load();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  // Mentee tasks setter
  const setMenteeTasks = useCallback((updated: (prev: Task[]) => Task[]) => {
    setMenteeTasksState((prev) => {
      const next = updated(prev);
      // Always the database. This used to fall back to localStorage whenever the
      // board started empty — which was every client, so no goal a client wrote
      // ever reached the mentor, and it vanished if they changed browser.
      (async () => {
        for (const task of next) {
          if (task.id === "reg-node") continue;
          const { error } = await (supabase as any).from("user_tasks").upsert({
            id: task.id, user_id: uid, title: task.title, icon: task.icon,
            status: task.status, position: task.position,
            track: "mentee", steps: task.steps ?? [],
          }, { onConflict: "id" });
          if (error) {
            console.error("mentee task save failed:", error.message);
            setSaveError(error.message);
            return;
          }
        }
        const nextIds = next.map((t) => t.id);
        for (const task of prev.filter((t) => t.id !== "reg-node" && !nextIds.includes(t.id))) {
          await (supabase as any).from("user_tasks").delete().eq("id", task.id);
        }
        setSaveError(null);
      })();
      return next;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  // Mentor tasks setter — saves with track='mentor', user_id=uid
  const setMentorTasks = useCallback((updated: (prev: Task[]) => Task[]) => {
    setMentorTasksState((prev) => {
      const next = updated(prev);
      // Persist to DB async (fire-and-forget)
      (async () => {
        for (const task of next) {
          const { error } = await (supabase as any).from("user_tasks").upsert({
            id: task.id,
            user_id: uid,
            title: task.title,
            icon: task.icon,
            status: task.status,
            position: task.position,
            track: "mentor",
            steps: task.steps ?? [],
          }, { onConflict: "id" });
          if (error) {
            console.error("mentor note save failed:", error.message);
            setSaveError(error.message);
            return;
          }
        }
        setSaveError(null);
        // Remove deleted tasks
        const nextIds = next.map((t) => t.id);
        const removed = prev.filter((t) => !nextIds.includes(t.id));
        for (const task of removed) {
          await (supabase as any).from("user_tasks").delete().eq("id", task.id);
        }
      })();
      return next;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  const menteeDisplay = menteeTasks.map((t) => (t.id === "reg-node" ? { ...t, title: regTitle } : t));
  const roadmapTasks = menteeDisplay.filter((t) => ["done", "in_progress", "todo"].includes(t.status));

  if (!ready) {
    return (
      <div className="min-h-screen bg-[#0f172a] flex items-center justify-center">
        <div className="w-8 h-8 border-2 border-[#F59E0B] border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  // Tab labels
  const tab1Label = isAdmin
    ? (isAr ? "أهداف العميل" : "Client's Goals")
    : (isAr ? "أهدافي" : "My Goals");
  const tabSessionsLabel = isAdmin
    ? (isAr ? "جلسات العميل" : "Client's Sessions")
    : (isAr ? "جلساتي" : "My Sessions");
  const tab2Label = isAdmin
    ? (isAr ? "ملاحظات (المنتور)" : "Notes (Mentor)")
    : (isAr ? "ملاحظات المنتور" : "Mentor Notes");

  return (
    <div className="bg-[#0f172a] min-h-screen flex flex-col">
      {/* Client name header (admin view) */}
      {isAdmin && clientName && (
        <div style={{
          padding: "16px 24px 12px",
          borderBottom: "1px solid rgba(245,158,11,0.08)",
          background: "rgba(13,21,38,0.7)",
        }}>
          <div className="flex items-center gap-3">
            <div style={{
              width: "36px", height: "36px", borderRadius: "50%",
              background: "linear-gradient(135deg, #F59E0B, #D97706)",
              display: "flex", alignItems: "center", justifyContent: "center",
              fontWeight: 900, fontSize: "1rem", color: "#0f172a", flexShrink: 0,
            }}>
              {clientName.charAt(0).toUpperCase()}
            </div>
            <div>
              <p style={{ color: "white", fontWeight: 800, fontSize: "1rem", lineHeight: 1.2 }}>{clientName}</p>
              <p style={{ color: "rgba(255,255,255,0.4)", fontSize: "0.75rem" }}>
                {isAr ? "لوحة الرحلة" : "Journey Board"}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* ── TOP: Horizontal Roadmap ── */}
      <div
        className="sticky top-0 z-10 flex-shrink-0"
        style={{
          background: "rgba(13,21,38,0.97)",
          borderBottom: "1px solid rgba(245,158,11,0.12)",
          backdropFilter: "blur(12px)",
        }}
      >
        <HorizontalRoadmap doneTasks={roadmapTasks} sessions={sessionMilestones} locale={locale} />
      </div>

      {/* ── BOTTOM: Tabs + Kanban ── */}
      <div className="flex-1 overflow-auto" style={{ padding: "1.5rem 1.5rem 2rem" }}>
        {/* Save failure — the note is NOT stored, say so plainly */}
        {saveError && (
          <div style={{
            marginBottom: "16px", padding: "12px 16px", borderRadius: "8px",
            background: "rgba(239,68,68,0.10)", border: "1px solid rgba(239,68,68,0.30)",
            color: "#FCA5A5", fontSize: "0.83rem", lineHeight: 1.6,
          }}>
            {isAr
              ? "الملاحظة دي مااتسجلتش. اعمل ريفريش وجرّب تاني، لو فضلت تفشل، صلاحيات حسابك محتاجة مراجعة."
              : "That note was not saved. Refresh and try again, if it keeps failing, your account's permissions need checking."}
          </div>
        )}

        {/* Tab bar */}
        <div className="flex gap-0 mb-6" style={{ borderBottom: "1px solid rgba(245,158,11,0.12)" }}>
          {([
            { key: "mentee" as const, label: tab1Label, count: 0 },
            { key: "sessions" as const, label: tabSessionsLabel, count: 0 },
            { key: "mentor" as const, label: tab2Label, count: mentorTasks.length },
          ]).map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              style={{
                padding: "10px 20px",
                fontWeight: 700,
                fontSize: "0.875rem",
                cursor: "pointer",
                background: "none",
                border: "none",
                borderBottom: `2px solid ${activeTab === tab.key ? "#F59E0B" : "transparent"}`,
                color: activeTab === tab.key ? "#F59E0B" : "rgba(255,255,255,0.4)",
                transition: "all 0.15s",
                marginBottom: "-1px",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                {tab.label}
                {tab.count > 0 && (
                  <span style={{
                    fontSize: "0.68rem", fontWeight: 800, padding: "1px 7px", borderRadius: "999px",
                    background: activeTab === tab.key ? "rgba(245,158,11,0.20)" : "rgba(167,139,250,0.18)",
                    color: activeTab === tab.key ? "#F59E0B" : "#A78BFA",
                  }}>
                    {tab.count}
                  </span>
                )}
              </span>
            </button>
          ))}
        </div>

        {/* Tab content */}
        {activeTab === "mentee" && (
          <KanbanBoard
            tasks={menteeDisplay}
            setTasks={setMenteeTasks}
            userId={userId}
            locale={locale}
            useDB={true}
            readOnly={isAdmin}
            trackLabel={isAdmin ? (isAr ? "أهداف العميل" : "Client's Goals") : (isAr ? "أهدافي" : "My Goals")}
            trackColor="#F59E0B"
          />
        )}

        {activeTab === "sessions" && (
          <SessionRecords
            viewer={isAdmin ? "mentor" : "mentee"}
            targetUserId={isAdmin ? targetUserId : undefined}
            clientName={clientName}
            focusBookingId={focusBookingId}
            isAr={isAr}
          />
        )}

        {activeTab === "mentor" && (
          <>
            {!isAdmin && mentorTasks.length === 0 ? (
              <div style={{
                background: "rgba(139,92,246,0.06)",
                border: "1px solid rgba(139,92,246,0.15)",
                borderRadius: "12px",
                padding: "48px 24px",
                textAlign: "center",
              }}>
                <div style={{ marginBottom: "12px", display: "flex", justifyContent: "center" }}>
                  <StickyNote size={32} style={{ color: "rgba(167,139,250,0.5)" }} />
                </div>
                <p style={{ color: "rgba(167,139,250,0.7)", fontSize: "0.9rem", fontWeight: 600 }}>
                  {isAr ? "لسه مفيش ملاحظات من المنتور" : "No notes from mentor yet"}
                </p>
                <p style={{ color: "rgba(255,255,255,0.25)", fontSize: "0.8rem", marginTop: "6px" }}>
                  {isAr ? "ملاحظات المنتور هتظهر هنا بعد أول جلسة ليك" : "Mentor notes will appear here after your first session"}
                </p>
              </div>
            ) : (
              <KanbanBoard
                tasks={mentorTasks}
                setTasks={setMentorTasks}
                userId={userId}
                locale={locale}
                useDB={true}
                readOnly={!isAdmin}
                trackLabel={isAdmin ? (isAr ? "ملاحظات (المنتور)" : "Mentor Notes") : (isAr ? "ملاحظات المنتور" : "Mentor Notes")}
                trackColor="#A78BFA"
              />
            )}
          </>
        )}
      </div>
    </div>
  );
}
