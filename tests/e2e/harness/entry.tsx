import { createRoot } from "react-dom/client";
import SessionRecords from "@/components/sessions/SessionRecords";
import WorkshopBookingPanel from "@/components/workshops/WorkshopBookingPanel";
import ChangeSession from "@/components/booking/ChangeSession";
import WorkshopProgress from "@/components/booking/WorkshopProgress";
import ChatWidget from "@/components/chat/ChatWidget";
import FeedbackPanel from "@/components/session/FeedbackPanel";
import TranscriptPanel from "@/components/session/TranscriptPanel";
import MentorSessionList from "@/components/layout/MentorSessionList";

/**
 * The real components, mounted on a bare page. Which one, as whom, and in which
 * language comes from the URL, so a test can open "the workshop page as Huda".
 */
const q = new URLSearchParams(location.search);
const uid = q.get("uid");
const lang = q.get("lang") ?? "en";
const w = window as unknown as { __lang: string; __uid: string | null };
w.__lang = lang;
w.__uid = uid;
document.documentElement.lang = lang;
document.documentElement.dir = lang === "ar" ? "rtl" : "ltr";

// Whoever the URL says is signed in, the way a cookie would say it.
const realFetch = window.fetch.bind(window);
window.fetch = (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (uid) headers.set("x-test-user", uid);
  return realFetch(input, { ...init, headers });
};

const isAr = lang === "ar";
const view = q.get("view");

function App() {
  switch (view) {
    case "records":
      return (
        <SessionRecords
          viewer={(q.get("as") as "mentee" | "mentor") ?? "mentee"}
          targetUserId={q.get("target") ?? undefined}
          clientName={q.get("clientName")}
          focusBookingId={q.get("focus")}
          isAr={isAr}
        />
      );
    case "workshop":
      return (
        <WorkshopBookingPanel
          workshopId={q.get("workshop")!}
          workshopTitle="Career Design"
          isAr={isAr}
          accentColor="#F59E0B"
          sessionCount={Number(q.get("sessions") ?? 4)}
        />
      );
    case "change":
      return (
        <ChangeSession
          bookingId={q.get("booking")!}
          isAr={isAr}
          mode={(q.get("mode") as "client" | "mentor") ?? "client"}
          offeringKey={q.get("offering") ?? undefined}
          startsAt={q.get("startsAt")}
          remaining={q.get("remaining") ? Number(q.get("remaining")) : undefined}
          clientName={q.get("clientName")}
          canCancel={q.get("canCancel") !== "false"}
        />
      );
    case "progress":
      return (
        <WorkshopProgress
          total={Number(q.get("total") ?? 4)}
          sessions={JSON.parse(q.get("sessions") ?? "[]")}
          isAr={isAr}
          compact={q.get("compact") === "1"}
        />
      );
    case "chat":
      return <><p className="text-white">Page behind the chat</p><ChatWidget /></>;
    case "feedback":
      return <FeedbackPanel bookingId={q.get("booking")!} isAr={isAr} staff={q.get("staff") === "1"} />;
    case "transcript":
      return <TranscriptPanel bookingId={q.get("booking")!} isAr={isAr} staff={q.get("staff") === "1"} />;
    case "mentor-list":
      return <MentorSessionList mode={(q.get("mode") as "sessions" | "feedback") ?? "sessions"} />;
    default:
      return <p>unknown view</p>;
  }
}

createRoot(document.getElementById("root")!).render(
  <div className="min-h-screen bg-[#0f172a] p-4 sm:p-8 font-sans">
    <div className="max-w-3xl mx-auto">
      <App />
    </div>
  </div>,
);
